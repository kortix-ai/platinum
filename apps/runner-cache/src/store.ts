// Runner cache storage: entry metadata in SQLite and blobs as files, both on
// the host's local disk, and optionally an S3 tier the committed blobs are
// copied to (s3.ts, replicate.ts). Without S3 the local disk is the only copy.
//
// Tenancy is (org_id, repo_id): the Platinum org the VM runs for and GitHub's
// repository id. Every statement that reads or writes an entry names both, so
// two orgs that run jobs of the same GitHub repository never share an entry.
//
// Entry lifecycle:
//   create   → one upsert guarded by UNIQUE(org_id, repo_id, scope, key, version).
//              A live pending lease or a committed row makes it fail; an
//              expired lease is taken over (new upload_id, new owner).
//   upload   → blocks staged under .staging/<upload_id>/, written to a temp
//              name and renamed, so a cut-off block never counts.
//   commit   → the blocklist (or single-shot PUT) assembles .staging/<id>/assembled.
//   finalize → by the upload the caller's sandbox holds, never by key: size
//              must match, the file is renamed into place and the row flips to
//              committed in one guarded UPDATE. First finalize wins; committed
//              rows are immutable.
//   (S3)     → this host copies the blob to S3 in the background and records
//              s3_at; until then its disk is the only copy. A lookup that
//              finds nothing here asks the S3 index for the tenant's entries
//              of that scope and version and takes them in as rows whose
//              bytes are filled from S3 on first use. Eviction here only
//              frees this host: the S3 copy lives until the S3 retention.
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { rename, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { randomId } from './hmac.ts';
import type { LookupStep } from './scope.ts';
import type { Manifest, S3Tier } from './s3.ts';

export type Tenant = { orgId: string; repoId: number };

export type Entry = {
  id: number; org_id: string; repo_id: number; owner_id: number; scope: string; key: string; version: string;
  state: 'pending' | 'committed'; upload_id: string | null; blob_id: string; lease_owner: string | null;
  lease_exp: number | null; size: number | null; trusted: number;
  created_at: number; committed_at: number | null; last_access_at: number | null;
  run_id: string | null; job_id: string | null; event: string | null; sha: string | null; head_repo_id: number | null;
  prev_upload_id: string | null;
  // With an S3 tier only (columns added when the store opens with one).
  sha256?: string | null; s3_at?: number | null; s3_attempts?: number; s3_next_at?: number | null;
  s3_error?: string | null; s3_touched_at?: number | null;
};

/** Where a committed row can be served from: this disk, or S3 (filled on the way). */
export type Where = 'local' | 's3';

export type RepoCounter = 'hits' | 'misses' | 'saves' | 'write_denied' | 'bytes_saved' | 'bytes_restored';
export type RepoStats = {
  orgId: string; repoId: number; entries: number; bytes: number; prBytes: number;
  hits: number; misses: number; saves: number; writeDenied: number; bytesSaved: number; bytesRestored: number;
  updatedAt: number | null;
};

export type Provenance = { runId?: string | null; jobId?: string | null; event?: string | null; sha?: string | null; headRepoId?: number | null };

export type StoreOptions = {
  dir: string;
  leaseMs?: number;          // pending upload lease (default 60 min)
  stagingGcMs?: number;      // orphan staging dirs removed after this (default 2 h)
  maxEntryBytes?: number;    // hard cap on one entry (default 10 GiB)
  /** The S3 tier committed blobs are copied to (replicate.ts uploads and fills). Unset: local disk only. */
  s3?: S3Tier;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
};

export class StoreError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

export class Store {
  readonly db: Database;
  readonly dir: string;
  readonly leaseMs: number;
  readonly stagingGcMs: number;
  readonly maxEntryBytes: number;
  readonly s3: S3Tier | null;
  private log: (msg: string, fields?: Record<string, unknown>) => void;
  /** Per-uploadId staged + in-flight block byte sizes, bounding total disk written before commit. */
  private staged = new Map<string, { total: number; inFlight: number; items: Map<string, number> }>();
  /** Commit-path counters (exported as metrics). */
  readonly stats = { positionalCommits: 0, copiedCommits: 0, lateBlocks: 0 };

  constructor(o: StoreOptions) {
    this.dir = o.dir;
    this.leaseMs = o.leaseMs ?? 60 * 60_000;
    this.stagingGcMs = o.stagingGcMs ?? 2 * 60 * 60_000;
    this.maxEntryBytes = o.maxEntryBytes ?? 10 * 1024 ** 3;
    this.log = o.log ?? (() => {});
    this.s3 = o.s3 ?? null;
    mkdirSync(join(this.dir, '.staging'), { recursive: true });
    mkdirSync(join(this.dir, 'blobs'), { recursive: true });
    this.db = new Database(join(this.dir, 'runner-cache.sqlite'), { create: true });
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        org_id TEXT NOT NULL, repo_id INTEGER NOT NULL, owner_id INTEGER NOT NULL,
        scope TEXT NOT NULL, key TEXT NOT NULL, version TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending','committed')),
        upload_id TEXT UNIQUE, blob_id TEXT NOT NULL UNIQUE,
        lease_owner TEXT, lease_exp INTEGER,
        size INTEGER, trusted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, committed_at INTEGER, last_access_at INTEGER,
        run_id TEXT, job_id TEXT, event TEXT, sha TEXT, head_repo_id INTEGER,
        prev_upload_id TEXT,
        UNIQUE (org_id, repo_id, scope, key, version)
      );
      CREATE INDEX IF NOT EXISTS entries_lookup ON entries (org_id, repo_id, scope, version, state, committed_at DESC);
      CREATE INDEX IF NOT EXISTS entries_lease ON entries (state, lease_exp);
      CREATE INDEX IF NOT EXISTS entries_lru ON entries (org_id, repo_id, trusted, last_access_at);
      -- Per-repository counters. Survive restarts; never read on the request path.
      CREATE TABLE IF NOT EXISTS repo_stats (
        org_id TEXT NOT NULL, repo_id INTEGER NOT NULL,
        hits INTEGER NOT NULL DEFAULT 0, misses INTEGER NOT NULL DEFAULT 0,
        saves INTEGER NOT NULL DEFAULT 0, write_denied INTEGER NOT NULL DEFAULT 0,
        bytes_saved INTEGER NOT NULL DEFAULT 0, bytes_restored INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (org_id, repo_id)
      );
    `);
    // The S3 tier's columns, added in place when it is turned on. Existing
    // committed rows then have s3_at NULL: they join the upload queue.
    if (this.s3) {
      const have = new Set(this.all<{ name: string }>('PRAGMA table_info(entries)').map(c => c.name));
      for (const [c, ty] of S3_COLUMNS) if (!have.has(c)) this.db.exec(`ALTER TABLE entries ADD COLUMN ${c} ${ty}`);
      this.db.exec(`CREATE INDEX IF NOT EXISTS entries_s3_queue ON entries (s3_next_at) WHERE s3_at IS NULL AND state = 'committed'`);
    }
  }

  close() { this.db.close(); }

  private all<T>(sql: string, p: SQLQueryBindings[] = []): T[] { return this.db.query(sql).all(...p) as T[]; }
  private one<T>(sql: string, p: SQLQueryBindings[] = []): T | null { return (this.db.query(sql).get(...p) as T | null) ?? null; }
  private run(sql: string, p: SQLQueryBindings[] = []): number { return this.db.query(sql).run(...p).changes; }

  stagingDir = (uploadId: string) => join(this.dir, '.staging', uploadId);
  /** blobs/<org>/<repo>/<blob>.bin. Org ids are generated ids; anything else is refused before a path is built. */
  blobPath = (e: Pick<Entry, 'org_id' | 'repo_id' | 'blob_id'>) => {
    if (!/^[A-Za-z0-9_-]+$/.test(e.org_id)) throw new StoreError(400, 'invalid org id');
    return join(this.dir, 'blobs', e.org_id, String(e.repo_id), `${e.blob_id}.bin`);
  };
  hasLocal = (e: Pick<Entry, 'org_id' | 'repo_id' | 'blob_id'>) => existsSync(this.blobPath(e));

  // ─── create ──────────────────────────────────────────────────────────────

  /**
   * Reserve (org, repo, scope, key, version). Returns the pending row, or null
   * if taken. One statement: two racing creates cannot both win, the loser's
   * ON CONFLICT sees the winner's live lease and changes nothing.
   */
  async create(a: Tenant & { ownerId: number; scope: string; key: string; version: string; leaseOwner: string; trusted: boolean; prov?: Provenance; now?: number }): Promise<Entry | null> {
    const now = a.now ?? Date.now();
    const livePending = this.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM entries WHERE org_id = ? AND repo_id = ? AND state = 'pending' AND lease_exp > ?`,
      [a.orgId, a.repoId, now],
    )?.n ?? 0;
    if (livePending >= 32) return null;
    const p = a.prov ?? {};
    const row = this.one<Entry>(`
      INSERT INTO entries (org_id, repo_id, owner_id, scope, key, version, state, upload_id, blob_id, lease_owner, lease_exp,
                           trusted, created_at, run_id, job_id, event, sha, head_repo_id)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (org_id, repo_id, scope, key, version) DO UPDATE SET
        upload_id = excluded.upload_id, blob_id = excluded.blob_id, lease_owner = excluded.lease_owner,
        lease_exp = excluded.lease_exp, created_at = excluded.created_at, trusted = excluded.trusted,
        run_id = excluded.run_id, job_id = excluded.job_id, event = excluded.event, sha = excluded.sha,
        head_repo_id = excluded.head_repo_id, prev_upload_id = entries.upload_id
      WHERE entries.state = 'pending' AND COALESCE(entries.lease_exp, 0) <= excluded.created_at
      RETURNING *`, [a.orgId, a.repoId, a.ownerId, a.scope, a.key, a.version, randomId(), randomId(), a.leaseOwner,
      now + this.leaseMs, a.trusted ? 1 : 0, now, p.runId ?? null, p.jobId ?? null, p.event ?? null, p.sha ?? null,
      p.headRepoId ?? null]);
    // A crashed writer's lease was taken over: its staged blocks are dead
    // (they belong to the old upload_id) and its finalize will find no row.
    if (row?.prev_upload_id) {
      this.staged.delete(row.prev_upload_id);
      rmSync(this.stagingDir(row.prev_upload_id), { recursive: true, force: true });
    }
    return row;
  }

  /** The pending row behind an upload id, if its lease is still live. */
  async liveUpload(uploadId: string, now = Date.now()): Promise<Entry | null> {
    const e = this.one<Entry>(`SELECT * FROM entries WHERE upload_id = ? AND state = 'pending'`, [uploadId]);
    return e && (e.lease_exp ?? 0) > now ? e : null;
  }

  // ─── blob writes ─────────────────────────────────────────────────────────

  private stagedRec(uploadId: string) {
    let rec = this.staged.get(uploadId);
    if (!rec) { rec = { total: 0, inFlight: 0, items: new Map() }; this.staged.set(uploadId, rec); }
    return rec;
  }

  private stagedBudget(uploadId: string, itemKey: string): number {
    const rec = this.staged.get(uploadId);
    if (!rec) return this.maxEntryBytes;
    const existing = rec.items.get(itemKey) ?? 0;
    return Math.max(0, this.maxEntryBytes - (rec.total - existing + rec.inFlight));
  }

  private reserveStaged(uploadId: string, itemKey: string, bytes: number): () => void {
    const rec = this.stagedRec(uploadId);
    const existing = rec.items.get(itemKey) ?? 0;
    if (rec.total - existing + rec.inFlight + bytes > this.maxEntryBytes) {
      throw new StoreError(413, 'entry too large');
    }
    rec.inFlight += bytes;
    let released = false;
    return () => { if (!released) { released = true; rec.inFlight -= bytes; } };
  }

  private recordStaged(uploadId: string, itemKey: string, bytes: number) {
    const rec = this.stagedRec(uploadId);
    const prev = rec.items.get(itemKey) ?? 0;
    rec.total = rec.total - prev + bytes;
    rec.items.set(itemKey, bytes);
  }

  private async writeAtomically(path: string, body: ReadableStream<Uint8Array> | null, expected: number | null, maxBytes = this.maxEntryBytes): Promise<number> {
    if (expected !== null && expected > maxBytes) throw new StoreError(413, 'entry too large');
    const tmp = `${path}.${randomId()}.tmp`;
    let n = 0;
    try {
      const out = createWriteStream(tmp);
      if (body) {
        await pipeline(
          (async function* () {
            for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
              n += chunk.byteLength;
              if (n > maxBytes) throw new StoreError(413, 'entry too large');
              yield chunk;
            }
          })(),
          out,
        );
      } else {
        await new Promise<void>((res, rej) => out.end((e?: Error | null) => (e ? rej(e) : res())));
      }
      if (expected !== null && n !== expected) throw new StoreError(400, `short body: got ${n} of ${expected} bytes`);
      await rename(tmp, path);
      return n;
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
  }

  /** Single-shot PUT (x-ms-blob-type: BlockBlob without comp=block). */
  async putWhole(uploadId: string, body: ReadableStream<Uint8Array> | null, contentLength: number | null): Promise<number> {
    const dir = this.stagingDir(uploadId);
    mkdirSync(dir, { recursive: true });
    const release = contentLength !== null && contentLength > 0 ? this.reserveStaged(uploadId, '__whole__', contentLength) : () => {};
    try {
      const budget = contentLength !== null && contentLength > 0 ? contentLength : this.stagedBudget(uploadId, '__whole__');
      const n = await this.writeAtomically(join(dir, 'assembled'), body, contentLength, budget);
      this.recordStaged(uploadId, '__whole__', n);
      return n;
    } finally {
      release();
    }
  }

  /**
   * PUT ?comp=block&blockid=<b64>.
   *
   * Fast path, for the block ids the Azure JS SDK generates (what
   * @actions/cache uploads with): base64(<uuid><12-digit index>), committed in
   * index order. Block 0 fixes the block size B, and every block is written
   * straight into the final file at index × B (only the last block may be
   * shorter), so the blocklist needs no copy. A marker records each block that
   * arrived whole; a block cut off mid-body leaves no marker and the commit
   * refuses. Blocks that arrive before block 0, and any other id format, are
   * staged as separate files (placed or concatenated at commit).
   */
  async putBlock(uploadId: string, blockId: string, body: ReadableStream<Uint8Array> | null, contentLength: number | null): Promise<number> {
    if (!blockId || blockId.length > 1024) throw new StoreError(400, 'invalid block id');
    const dir = this.stagingDir(uploadId);
    mkdirSync(join(dir, 'blocks'), { recursive: true });
    const sdk = sdkBlock(blockId);
    if (sdk && contentLength !== null && contentLength > 0) {
      const B = sdk.index === 0 ? contentLength : readBlockSize(dir, sdk.prefix);
      if (sdk.index === 0) writeFileSync(join(dir, `B.${sdk.prefix}`), String(contentLength));
      if (B !== null) {
        if (sdk.index > 0 && contentLength > B) throw new StoreError(400, 'block larger than block 0');
        const key = `p:${sdk.prefix}:${sdk.index}`;
        const release = this.reserveStaged(uploadId, key, contentLength);
        try {
          const n = await this.writeAt(join(dir, 'positional'), sdk.index * B, body, contentLength);
          this.recordStaged(uploadId, key, n);
          writeFileSync(join(dir, 'blocks', `${sdk.prefix}.${sdk.index}.placed`), String(n));
          return n;
        } finally {
          release();
        }
      }
    }
    const key = `b:${blockId}`;
    const release = contentLength !== null && contentLength > 0 ? this.reserveStaged(uploadId, key, contentLength) : () => {};
    try {
      const budget = contentLength !== null && contentLength > 0 ? contentLength : this.stagedBudget(uploadId, key);
      const n = await this.writeAtomically(join(dir, 'blocks', blockFile(blockId)), body, contentLength, budget);
      this.recordStaged(uploadId, key, n);
      return n;
    } finally {
      release();
    }
  }

  private async writeAt(path: string, offset: number, body: ReadableStream<Uint8Array> | null, expected: number): Promise<number> {
    if (offset + expected > this.maxEntryBytes) throw new StoreError(413, 'entry too large');
    if (!existsSync(path)) closeSync(openSync(path, 'a'));
    let n = 0;
    const out = createWriteStream(path, { flags: 'r+', start: offset });
    await pipeline(
      (async function* () {
        if (!body) return;
        for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
          n += chunk.byteLength;
          if (n > expected) throw new StoreError(400, 'block longer than its content-length');
          yield chunk;
        }
      })(),
      out,
    );
    if (n !== expected) throw new StoreError(400, `short body: got ${n} of ${expected} bytes`);
    return n;
  }

  /** PUT ?comp=blocklist: the entry is the listed blocks, in exactly the listed order. */
  async commitBlocks(uploadId: string, blockIds: string[]): Promise<number> {
    const dir = this.stagingDir(uploadId);
    if (!blockIds.length) throw new StoreError(400, 'empty blocklist');
    if (blockIds.length > 50_000) throw new StoreError(400, 'too many blocks');
    const sdk = blockIds.map(sdkBlock);
    const positional = existsSync(join(dir, 'positional'));
    if (sdk.every(b => b) && sdk.every((b, i) => b!.index === i && b!.prefix === sdk[0]!.prefix)) {
      const total = await this.commitPositional(dir, sdk[0]!.prefix, blockIds);
      this.staged.delete(uploadId);
      return total;
    }
    if (positional) throw new StoreError(400, 'blocklist order does not match the staged block indices');
    const blocks = blockIds.map(id => join(dir, 'blocks', blockFile(id)));
    const sizes = new Map<string, number>();
    let total = 0;
    for (const b of blocks) {
      let sz = sizes.get(b);
      if (sz === undefined) {
        if (!existsSync(b)) throw new StoreError(400, 'blocklist references a block that was never staged');
        sz = statSync(b).size;
        sizes.set(b, sz);
      }
      total += sz;
      if (total > this.maxEntryBytes) throw new StoreError(413, 'entry too large');
    }
    const tmp = join(dir, `assembled.${randomId()}.tmp`);
    try {
      await pipeline(async function* () {
        for (const b of blocks) yield* createReadStream(b, { highWaterMark: 4 << 20 });
      }, createWriteStream(tmp));
      await rename(tmp, join(dir, 'assembled'));
    } catch (e) {
      await rm(tmp, { force: true });
      throw e;
    }
    rmSync(join(dir, 'blocks'), { recursive: true, force: true });
    this.staged.delete(uploadId);
    this.stats.copiedCommits++;
    return total;
  }

  private async commitPositional(dir: string, prefix: string, blockIds: string[]): Promise<number> {
    const n = blockIds.length;
    const lens: number[] = [];
    const late: Array<{ i: number; file: string }> = [];
    for (let i = 0; i < n; i++) {
      const marker = join(dir, 'blocks', `${prefix}.${i}.placed`);
      const file = join(dir, 'blocks', blockFile(blockIds[i]!));
      if (existsSync(marker)) lens.push(Number(readFileSync(marker, 'utf8')));
      else if (existsSync(file)) { lens.push(statSync(file).size); late.push({ i, file }); }
      else throw new StoreError(400, 'blocklist references a block that was never staged');
    }
    const B = n === 1 ? lens[0]! : readBlockSize(dir, prefix);
    if (B === null) throw new StoreError(400, 'block 0 was never staged');
    for (let i = 0; i < n; i++) {
      const ok = i < n - 1 ? lens[i] === B : lens[i]! <= B && lens[i]! > 0;
      if (!ok) throw new StoreError(400, 'block sizes are inconsistent');
    }
    const total = (n - 1) * B + lens[n - 1]!;
    if (total > this.maxEntryBytes) throw new StoreError(413, 'entry too large');
    const path = join(dir, 'positional');
    for (const { i, file } of late) {
      if (!existsSync(path)) closeSync(openSync(path, 'a'));
      await pipeline(createReadStream(file, { highWaterMark: 4 << 20 }), createWriteStream(path, { flags: 'r+', start: i * B }));
    }
    await truncate(path, total);
    await rename(path, join(dir, 'assembled'));
    rmSync(join(dir, 'blocks'), { recursive: true, force: true });
    this.stats.positionalCommits++;
    this.stats.lateBlocks += late.length;
    return total;
  }

  // ─── finalize ────────────────────────────────────────────────────────────

  async finalize(a: Tenant & { scope: string; key: string; version: string; leaseOwner: string; sizeBytes: number; now?: number }):
    Promise<{ ok: true; entry: Entry } | { ok: false; message: string }> {
    const now = a.now ?? Date.now();
    const e = this.one<Entry>(
      `SELECT * FROM entries WHERE org_id = ? AND repo_id = ? AND scope = ? AND key = ? AND version = ? AND state = 'pending' AND lease_owner = ?`,
      [a.orgId, a.repoId, a.scope, a.key, a.version, a.leaseOwner]);
    if (!e || !e.upload_id) return { ok: false, message: 'no pending upload for this key held by this runner' };
    const uploadId = e.upload_id;
    const fail = (message: string) => {
      this.run(`DELETE FROM entries WHERE id = ? AND upload_id = ? AND state = 'pending'`, [e.id, uploadId]);
      this.staged.delete(uploadId);
      rmSync(this.stagingDir(uploadId), { recursive: true, force: true });
      return { ok: false as const, message };
    };
    if ((e.lease_exp ?? 0) <= now) return fail('upload lease expired');
    const assembled = join(this.stagingDir(uploadId), 'assembled');
    const dest = this.blobPath(e);
    mkdirSync(join(dest, '..'), { recursive: true });
    // Rename BEFORE stat so a concurrent upload cannot swap assembled after size verification.
    try { await rename(assembled, dest); } catch { return fail('upload incomplete: nothing was committed'); }
    const st = await stat(dest).catch(() => null);
    if (!st) return fail('upload incomplete: nothing was committed');
    if (st.size !== a.sizeBytes) {
      await rm(dest, { force: true });
      return fail(`size mismatch: uploaded ${st.size}, finalize says ${a.sizeBytes}`);
    }
    const r = this.run(
      `UPDATE entries SET state = 'committed', size = ?, committed_at = ?, last_access_at = ?, upload_id = NULL, lease_owner = NULL, lease_exp = NULL
       WHERE id = ? AND upload_id = ? AND state = 'pending'`,
      [st.size, now, now, e.id, uploadId]);
    this.staged.delete(uploadId);
    rmSync(this.stagingDir(uploadId), { recursive: true, force: true });
    if (r !== 1) {
      await rm(dest, { force: true });
      return { ok: false, message: 'another job finalized this cache first' };
    }
    return { ok: true, entry: { ...e, state: 'committed', size: st.size, committed_at: now } };
  }

  // ─── lookup ──────────────────────────────────────────────────────────────

  /** Where a committed row can be served from, or null: on no disk and not in S3 (dangling). */
  private where(r: Entry): Where | null {
    if (this.hasLocal(r)) return 'local';
    if (this.s3 && r.s3_at != null) return 's3';
    return null;
  }

  /**
   * Run the lookup plan within one tenant; the first step with a servable
   * committed match wins. Dangling rows self-heal. With `remote` (the S3
   * index, replicate.ts), a step that finds nothing here first takes in the
   * tenant's entries of that scope and version from S3, once per scope per
   * lookup, and looks again.
   */
  async lookup(t: Tenant, version: string, plan: LookupStep[], now = Date.now(),
    remote?: (t: Tenant, scope: string, version: string) => Promise<void>): Promise<(Entry & { where: Where }) | null> {
    const synced = new Set<string>();
    for (const step of plan) {
      for (;;) {
        const hit = await this.lookupStep(t, version, step, now);
        if (hit) return hit;
        if (!remote || synced.has(step.scope)) break;
        synced.add(step.scope);
        try { await remote(t, step.scope, version); } catch (err) { this.log('s3 index lookup failed', { err: String(err).slice(0, 200) }); break; }
      }
    }
    return null;
  }

  private async lookupStep(t: Tenant, version: string, step: LookupStep, now: number): Promise<(Entry & { where: Where }) | null> {
    // Byte-wise, case-sensitive prefix match. Never LIKE (case-insensitive, wildcards).
    const rows = step.mode === 'exact'
      ? this.all<Entry>(`SELECT * FROM entries WHERE org_id = ? AND repo_id = ? AND scope = ? AND version = ? AND state = 'committed' AND key = ?`,
        [t.orgId, t.repoId, step.scope, version, step.key])
      : this.all<Entry>(`SELECT * FROM entries WHERE org_id = ? AND repo_id = ? AND scope = ? AND version = ? AND state = 'committed'
                           AND substr(key, 1, length(?)) = ? ORDER BY committed_at DESC, id DESC`,
        [t.orgId, t.repoId, step.scope, version, step.key, step.key]);
    for (const r of rows) {
      const w = this.where(r);
      if (!w) { await this.delete(r.id); continue; }
      this.run(`UPDATE entries SET last_access_at = ? WHERE id = ?`, [now, r.id]);
      return { ...r, where: w };
    }
    return null;
  }

  /**
   * Take in an entry from the S3 index as a committed row whose bytes are in
   * S3 only. Nothing changes when this host already has a row for the key
   * (pending or committed) or for the blob. True when a row was added.
   */
  importRemote(m: Manifest, touchedAt: number, now = Date.now()): boolean {
    if (!this.s3) return false;
    return this.run(`
      INSERT INTO entries (org_id, repo_id, owner_id, scope, key, version, state, blob_id, size, trusted, created_at, committed_at,
                           last_access_at, run_id, job_id, event, sha, head_repo_id, sha256, s3_at, s3_touched_at)
      VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`,
    [m.org_id, m.repo_id, m.owner_id, m.scope, m.key, m.version, m.blob_id, m.size, m.trusted ? 1 : 0, now, m.committed_at,
      now, m.run_id, m.job_id, m.event, m.sha, m.head_repo_id, m.sha256, now, touchedAt]) === 1;
  }

  /** Record that a committed row's blob and index object are in S3 (replicate.ts). False: the row is gone. */
  markUploaded(e: Pick<Entry, 'id' | 'blob_id'>, sha256: string, now = Date.now()): boolean {
    return this.run(`UPDATE entries SET s3_at = ?, s3_touched_at = ?, sha256 = ?, s3_error = NULL WHERE id = ? AND blob_id = ? AND state = 'committed'`,
      [now, now, sha256, e.id, e.blob_id]) === 1;
  }

  /** A failed upload's next attempt (replicate.ts). */
  markUploadFailed(id: number, attempts: number, nextAt: number, error: string) {
    this.run(`UPDATE entries SET s3_attempts = ?, s3_next_at = ?, s3_error = ? WHERE id = ?`, [attempts, nextAt, error.slice(0, 500), id]);
  }

  /** When an entry's S3 index object was last re-written (marked used). */
  markTouched(id: number, now = Date.now()) {
    this.run(`UPDATE entries SET s3_touched_at = ? WHERE id = ?`, [now, id]);
  }

  /** Committed rows not in S3 yet whose next attempt is due, oldest first (replicate.ts). */
  uploadQueue(skip: number[], limit: number, now = Date.now()): Entry[] {
    return this.all<Entry>(
      `SELECT * FROM entries WHERE state = 'committed' AND s3_at IS NULL AND COALESCE(s3_next_at, 0) <= ?
       ${skip.length ? `AND id NOT IN (${skip.map(() => '?').join(', ')})` : ''}
       ORDER BY COALESCE(s3_next_at, 0), id LIMIT ?`, [now, ...skip, limit]);
  }

  /** Committed rows not in S3 yet: what losing this host now would lose. */
  uploadPending(): { entries: number; bytes: number; oldestAt: number | null } {
    const r = this.one<{ n: number; b: number; oldest: number | null }>(
      `SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS b, MIN(committed_at) AS oldest FROM entries WHERE state = 'committed' AND s3_at IS NULL`);
    return { entries: r?.n ?? 0, bytes: r?.b ?? 0, oldestAt: r?.oldest ?? null };
  }

  /** Every queued upload due now (tests, a drain). */
  retryUploadsNow() { this.run(`UPDATE entries SET s3_next_at = 0 WHERE s3_at IS NULL`); }

  /** The blob ids among `ids` that have a row, committed or pending (the S3 index sync). */
  knownBlobIds(ids: string[]): Set<string> {
    return new Set(this.s3State(ids).keys());
  }

  /** The S3 state of rows by blob id (the local LRU). */
  s3State(ids: string[]): Map<string, { s3_at: number | null }> {
    const out = new Map<string, { s3_at: number | null }>();
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      for (const r of this.all<{ blob_id: string; s3_at: number | null }>(
        `SELECT blob_id, s3_at FROM entries WHERE blob_id IN (${chunk.map(() => '?').join(', ')})`, chunk)) out.set(r.blob_id, r);
    }
    return out;
  }

  /** A committed entry by its blob id, only within the tenant asking. */
  async byBlobId(t: Tenant, blobId: string): Promise<Entry | null> {
    return this.one<Entry>(`SELECT * FROM entries WHERE org_id = ? AND repo_id = ? AND blob_id = ? AND state = 'committed'`, [t.orgId, t.repoId, blobId]);
  }

  /** A row by id. */
  get(id: number): Entry | null { return this.one<Entry>(`SELECT * FROM entries WHERE id = ?`, [id]); }

  /**
   * Delete an entry on this host: its row and its files. Its S3 copy, if any,
   * stays (another host may restore it; the S3 retention removes it) unless
   * `remote`: the copy itself is gone or corrupt.
   */
  async delete(id: number, o: { remote?: boolean } = {}) {
    const e = this.one<Entry>(`DELETE FROM entries WHERE id = ? RETURNING *`, [id]);
    if (!e) return;
    this.dropFiles(e);
    if (o.remote && this.s3) await this.s3.delete(e).catch(err => this.log('s3 delete failed', { blob: e.blob_id, err: String(err) }));
  }

  private dropFiles(e: Entry) {
    if (e.upload_id) {
      this.staged.delete(e.upload_id);
      rmSync(this.stagingDir(e.upload_id), { recursive: true, force: true });
    }
    rmSync(this.blobPath(e), { force: true });
  }

  async list(t: Tenant): Promise<Entry[]> {
    return this.all<Entry>(`SELECT * FROM entries WHERE org_id = ? AND repo_id = ? ORDER BY created_at DESC, id DESC`, [t.orgId, t.repoId]);
  }

  // ─── housekeeping ────────────────────────────────────────────────────────

  /** Drop pending rows whose lease ran out (VMs gone mid-save) and their staging. */
  async reapLeases(now = Date.now()): Promise<number> {
    const rows = this.all<Entry>(`DELETE FROM entries WHERE state = 'pending' AND lease_exp <= ? RETURNING *`, [now]);
    for (const r of rows) this.dropFiles(r);
    return rows.length;
  }

  /** Staging dirs with no live pending row, older than stagingGcMs. */
  async gcStaging(now = Date.now()): Promise<number> {
    const root = join(this.dir, '.staging');
    let n = 0;
    for (const id of readdirSync(root)) {
      if (this.one(`SELECT id FROM entries WHERE upload_id = ? AND state = 'pending'`, [id])) continue;
      const age = now - statSync(join(root, id)).mtimeMs;
      if (age < this.stagingGcMs) continue;
      this.staged.delete(id);
      rmSync(join(root, id), { recursive: true, force: true });
      n++;
    }
    return n;
  }

  /** Every local blob file: path, blob id, size, last use (mtime: a hit or an S3 fill touches it). */
  localBlobs(): Array<{ path: string; file: string; blobId: string; size: number; mtimeMs: number }> {
    const out: Array<{ path: string; file: string; blobId: string; size: number; mtimeMs: number }> = [];
    const root = join(this.dir, 'blobs');
    for (const org of readdirSync(root)) {
      for (const repo of readdirSync(join(root, org))) {
        for (const f of readdirSync(join(root, org, repo))) {
          const path = join(root, org, repo, f);
          const st = statSync(path, { throwIfNoEntry: false });
          if (!st) continue;
          out.push({ path, file: f, blobId: f.replace(/\.bin$/, ''), size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }
    return out;
  }

  /**
   * Blob files with no row (a crash between rename and UPDATE, once the lease
   * reaper drops the pending row). A finalize in flight keeps its file: its
   * row is still pending. A fill from S3 in progress (`<blob>.bin.<id>.fill`)
   * is left alone for an hour.
   */
  async gcOrphanBlobs(now = Date.now()): Promise<number> {
    let n = 0;
    for (const f of this.localBlobs()) {
      if (f.file.endsWith('.fill')) {
        if (now - f.mtimeMs < 3600_000) continue;
      } else if (this.one(`SELECT id FROM entries WHERE blob_id = ?`, [f.blobId])) continue;
      rmSync(f.path, { force: true });
      n++;
    }
    return n;
  }

  /** Add to a repository's counters. */
  async count(t: Tenant, field: RepoCounter, by = 1) {
    this.run(`INSERT INTO repo_stats (org_id, repo_id, ${field}, updated_at) VALUES (?, ?, ?, ?)
              ON CONFLICT (org_id, repo_id) DO UPDATE SET ${field} = repo_stats.${field} + excluded.${field}, updated_at = excluded.updated_at`,
      [t.orgId, t.repoId, by, Date.now()]);
  }

  /** Counters plus committed entries and bytes, per (org, repository). */
  async repoStats(): Promise<RepoStats[]> {
    const k = (o: string, r: number) => `${o}\u0000${r}`;
    const counters = new Map(this.all<Record<string, number | string>>(`SELECT * FROM repo_stats`).map(r => [k(r.org_id as string, r.repo_id as number), r]));
    const sizes = new Map(this.all<{ org_id: string; repo_id: number; entries: number; bytes: number; pr_bytes: number }>(
      `SELECT org_id, repo_id, COUNT(*) AS entries, COALESCE(SUM(size), 0) AS bytes,
              COALESCE(SUM(CASE WHEN trusted = 0 THEN size ELSE 0 END), 0) AS pr_bytes
       FROM entries WHERE state = 'committed' GROUP BY org_id, repo_id`).map(r => [k(r.org_id, r.repo_id), r]));
    const keys = [...new Set([...counters.keys(), ...sizes.keys()])].sort();
    return keys.map(key => {
      const c = counters.get(key), z = sizes.get(key);
      const [orgId, repoId] = key.split('\u0000') as [string, string];
      const n = (f: string) => Number(c?.[f] ?? 0);
      return {
        orgId, repoId: Number(repoId), entries: z?.entries ?? 0, bytes: z?.bytes ?? 0, prBytes: z?.pr_bytes ?? 0,
        hits: n('hits'), misses: n('misses'), saves: n('saves'), writeDenied: n('write_denied'),
        bytesSaved: n('bytes_saved'), bytesRestored: n('bytes_restored'), updatedAt: c ? Number(c.updated_at) : null,
      };
    });
  }

  async usage(t: Tenant): Promise<{ trusted: number; pr: number }> {
    const rows = this.all<{ trusted: number; bytes: number }>(
      `SELECT trusted, COALESCE(SUM(size), 0) AS bytes FROM entries WHERE org_id = ? AND repo_id = ? AND state = 'committed' GROUP BY trusted`,
      [t.orgId, t.repoId]);
    return { trusted: rows.find(r => r.trusted === 1)?.bytes ?? 0, pr: rows.find(r => r.trusted === 0)?.bytes ?? 0 };
  }

  /**
   * Eviction. In order:
   *   1. entries idle (not hit) longer than idleMs, anywhere;
   *   2. per repository: PR-scope entries beyond prShare × budget, LRU first;
   *   3. per repository, still over budget: trusted entries beyond the trusted
   *      share ((1 − prShare) × budget), LRU first, then PR LRU;
   *   4. everything over maxTotalBytes → global LRU, PR first.
   * Trusted entries may use the whole budget while no PR needs room. A PR save
   * never pushes them below their share, so a fork PR can never flush the
   * default branch.
   *
   * `keep` (the entry being finalized) is never evicted. With `defaultScope`
   * (refs/heads/<default branch>), the newest entry of each key family there
   * (the key up to its last `-`) is kept too: it is what every branch and PR
   * restores from first.
   */
  async evict(o: {
    repoBudgetBytes: number; prShare: number; idleMs: number; maxTotalBytes?: number; tenant?: Tenant; now?: number;
    keep?: number; defaultScope?: string | null;
  }): Promise<number> {
    const now = o.now ?? Date.now();
    let n = 0;
    type Row = { id: number; org_id: string; repo_id: number; scope: string; key: string; size: number; trusted: number };
    const cols = 'id, org_id, repo_id, scope, key, size, trusted';
    const del = async (r: Row, reason: string) => {
      await this.delete(r.id); n++;
      this.log('evicted', { org: r.org_id, repo: r.repo_id, scope: r.scope, key: r.key, bytes: r.size, trusted: r.trusted === 1, reason });
    };
    for (const r of this.all<Row>(
      `SELECT ${cols} FROM entries WHERE state = 'committed' AND COALESCE(last_access_at, committed_at) < ?`, [now - o.idleMs])) {
      if (r.id !== o.keep) await del(r, 'idle');
    }
    const tenants: Tenant[] = o.tenant ? [o.tenant]
      : this.all<{ org_id: string; repo_id: number }>(`SELECT DISTINCT org_id, repo_id FROM entries`).map(r => ({ orgId: r.org_id, repoId: r.repo_id }));
    for (const t of tenants) {
      let { trusted, pr } = await this.usage(t);
      const budget = o.repoBudgetBytes;
      const prCap = Math.floor(budget * o.prShare);
      const trustedCap = budget - prCap;
      if (pr <= prCap && pr + trusted <= budget) continue;
      const lru = this.all<Row>(
        `SELECT ${cols} FROM entries WHERE org_id = ? AND repo_id = ? AND state = 'committed' ORDER BY COALESCE(last_access_at, committed_at) ASC, id ASC`,
        [t.orgId, t.repoId]);
      const prs = lru.filter(r => r.trusted === 0 && r.id !== o.keep);
      const protectedIds = new Set<number>();
      if (o.defaultScope) {
        const newest = new Map<string, number>();
        for (const r of lru) if (r.trusted === 1 && r.scope === o.defaultScope) newest.set(keyFamily(r.key), r.id); // LRU order: last wins
        for (const id of newest.values()) protectedIds.add(id);
      }
      const trusts = lru.filter(r => r.trusted === 1 && r.id !== o.keep && !protectedIds.has(r.id));
      while (pr > prCap && prs.length) { const r = prs.shift()!; await del(r, `pr share over ${prCap} bytes`); pr -= r.size; }
      while (pr + trusted > budget && trusted > trustedCap && trusts.length) {
        const r = trusts.shift()!; await del(r, `repo budget ${budget} bytes: trusted over its share (${trustedCap} bytes)`); trusted -= r.size;
      }
      while (pr + trusted > budget && prs.length) { const r = prs.shift()!; await del(r, `repo budget ${budget} bytes`); pr -= r.size; }
    }
    if (o.maxTotalBytes) {
      let total = this.one<{ b: number }>(`SELECT COALESCE(SUM(size), 0) AS b FROM entries WHERE state = 'committed'`)!.b;
      if (total > o.maxTotalBytes) {
        const rows = this.all<Row>(
          `SELECT ${cols} FROM entries WHERE state = 'committed' ORDER BY trusted ASC, COALESCE(last_access_at, committed_at) ASC`);
        for (const r of rows) {
          if (total <= o.maxTotalBytes) break;
          if (r.id === o.keep) continue;
          await del(r, `total over ${o.maxTotalBytes} bytes`); total -= r.size;
        }
      }
    }
    return n;
  }
}

/** The columns the S3 tier adds to entries. */
const S3_COLUMNS: Array<[string, string]> = [
  ['sha256', 'TEXT'], ['s3_at', 'INTEGER'], ['s3_attempts', 'INTEGER NOT NULL DEFAULT 0'],
  ['s3_next_at', 'INTEGER'], ['s3_error', 'TEXT'], ['s3_touched_at', 'INTEGER'],
];

/** A cache key's family: up to its last `-` (`turbo-Linux-<hash>` → `turbo-Linux`), the whole key without one. */
export const keyFamily = (key: string) => { const i = key.lastIndexOf('-'); return i > 0 ? key.slice(0, i) : key; };


/** Block ids from the Azure JS SDK: base64("<36-char uuid><12-digit index>"). */
function sdkBlock(blockId: string): { prefix: string; index: number } | null {
  if (blockId.length !== 64) return null;
  const raw = Buffer.from(blockId, 'base64').toString('latin1');
  const m = /^([0-9a-f-]{36})(\d{12})$/i.exec(raw);
  return m ? { prefix: m[1]!.toLowerCase(), index: Number(m[2]) } : null;
}

function readBlockSize(dir: string, prefix: string): number | null {
  try { return Number(readFileSync(join(dir, `B.${prefix}`), 'utf8')) || null; } catch { return null; }
}

function blockFile(blockId: string): string {
  return Buffer.from(blockId).toString('base64url');
}

/** Parse an Azure Put Block List body; order is preserved. */
export function parseBlockList(xml: string): string[] {
  const out: string[] = [];
  const re = /<(Latest|Committed|Uncommitted)>([^<]*)<\/\1>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) out.push(m[2]!.trim());
  return out;
}
