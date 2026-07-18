// Reuse-or-create for the "default" sandbox behind optional sandbox_id.
//
// The binding is REDISCOVERED via the API, never trusted blindly: the default
// box is tagged with metadata.mcp_default at create time. A verified in-memory
// HINT keeps the hot path cheap — a single GET of the last-known id — and falls
// back to a full tagged scan whenever that GET misses (reaper deleted it,
// fresh process, box no longer usable). So it survives MCP-server restarts,
// agent context compaction, and the phantom-ping reaper deleting the row, while
// avoiding a 200-row list on every no-id tool call.
//
// Frozen contract (inherited from the SDK): sandbox creation is NEVER retried
// and 429s are NEVER retried — a double-spawn is double-billing. The create is
// single-flighted so parallel first calls from one agent session cannot
// double-create; cross-process duplication is bounded by the tag re-check.

import { NotFoundError, type Platinum, type SandboxState } from '@platinum-dev/sdk';

export const DEFAULT_TAG = 'mcp_default';

/** States a default box can be reused from (running now, or resumable). */
const REUSABLE = new Set(['running', 'starting', 'resuming', 'restoring', 'unarchiving', 'stopped', 'archived']);

/** Rank a reusable state: 0 = live/coming-up (preferred), 1 = dormant. */
const dormant = (state: string) => (state === 'stopped' || state === 'archived' ? 1 : 0);

const isDefault = (s: { metadata?: unknown }) =>
  (s.metadata as Record<string, unknown> | undefined)?.[DEFAULT_TAG] === true;

export interface ResolvedSandbox {
  id: string;
  /** True when this call created the sandbox (echoed to the agent as "(auto-created)"). */
  created: boolean;
}

export interface DefaultSandboxOpts {
  template?: string;
  autoStopMinutes?: number;
}

/** Floor for a resolved template's RAM: honor the template's own default, but
 *  never spawn something so small it can't boot. pt-base enforces 512 already;
 *  this only guards a template that reports an absurdly low default. */
const MIN_DEFAULT_RAM_MB = 256;

export class DefaultSandboxManager {
  private createInFlight: Promise<ResolvedSandbox> | null = null;
  /** Last-known default id — a hint, re-verified by GET on every use. */
  private hintId: string | null = null;
  /** Resolved auto-create template (name + ram), cached after the first lookup
   *  so we don't re-list templates on every default-box create. */
  private tpl: { name: string; ramMb: number } | null = null;

  constructor(private readonly client: Platinum, private readonly opts: DefaultSandboxOpts = {}) {}

  /** GET the hinted id and return it only if it's still a usable default box. */
  private async getIfUsable(id: string): Promise<SandboxState | undefined> {
    try {
      const s = await this.client.sandboxes.get(id);
      if (!s.deletedAt && REUSABLE.has(s.state) && isDefault(s)) return s;
      return undefined;
    } catch (e) {
      // 404 = reaped; any other error = fall back to a scan rather than trust the hint.
      if (e instanceof NotFoundError) return undefined;
      return undefined;
    }
  }

  /** Full tagged scan (the cold path / hint miss). Paginates so a valid tagged
   *  default sitting past the first page isn't missed → a duplicate default
   *  created. Bounded (a few pages) to stay cheap; the hot path is the hint-GET,
   *  not this. Picks the best across scanned pages: live before dormant, newest
   *  first, and stops early once a live (non-dormant) default is in hand.
   *  NOTE: the cross-process race (two processes scanning + creating at once) is
   *  a separate server-side concern and out of scope here. */
  private async scan(): Promise<SandboxState | undefined> {
    const PAGE = 200;
    const MAX_PAGES = 5; // bound the cold path at ~1000 rows
    let best: SandboxState | undefined;
    let offset = 0;
    for (let p = 0; p < MAX_PAGES; p++) {
      const page = await this.client.sandboxes.list({ limit: PAGE, offset });
      for (const r of page.rows) {
        if (!isDefault(r) || !REUSABLE.has(r.state)) continue;
        const better = !best
          || dormant(r.state) < dormant(best.state)
          || (dormant(r.state) === dormant(best.state)
              && (r.createdAt ?? '').localeCompare(best.createdAt ?? '') > 0);
        if (better) best = r;
      }
      // A live default is immediately reusable — no need to page further.
      if (best && dormant(best.state) === 0) break;
      if (!page.has_more || page.rows.length === 0) break;
      offset += page.rows.length;
    }
    return best;
  }

  /** Find the tagged default box: verified hint first, then a full scan. */
  async find(): Promise<SandboxState | undefined> {
    if (this.hintId) {
      const hit = await this.getIfUsable(this.hintId);
      if (hit) return hit;
      this.hintId = null; // stale — fall through to a scan
    }
    const found = await this.scan();
    this.hintId = found?.id ?? null;
    return found;
  }

  /** Reuse the tagged default box, or create one (single-flighted, no retry). */
  async resolve(): Promise<ResolvedSandbox> {
    const existing = await this.find();
    if (existing) return { id: existing.id, created: false };

    // Single-flight: parallel first calls share one create. The promise is the
    // lock — it is set synchronously before any await so a concurrent resolve()
    // in the same tick still joins it.
    if (!this.createInFlight) {
      this.createInFlight = this.create().finally(() => { this.createInFlight = null; });
    }
    return this.createInFlight;
  }

  /** Resolve which template the auto-created default box uses. An explicit
   *  opts.template is trusted as-is (512 MB floor, unchanged behavior). With no
   *  pin, resolve a USABLE template once via templates.list(): prefer a ready
   *  `pt-base`, else the first ready template — hardcoding `pt-base` 404s on
   *  orgs that don't have it. No ready template at all → a prescriptive error. */
  private async resolveTemplate(): Promise<{ name: string; ramMb: number }> {
    if (this.opts.template) return { name: this.opts.template, ramMb: 512 };
    if (this.tpl) return this.tpl;
    const rows = await this.client.templates.list();
    const ready = rows.filter((t) => t.state === 'ready');
    const pick = ready.find((t) => t.name === 'pt-base') ?? ready[0];
    if (!pick) {
      throw new Error('No ready template in this org to auto-create a default sandbox — '
        + 'create one with sandbox_create and pass its sandbox_id, or add a template.');
    }
    // Honor the template's own default RAM (falls back to 512), floored so a
    // mis-reported tiny default can't spawn an unbootable box.
    const ramMb = Math.max(pick.defaultRamMb ?? 512, MIN_DEFAULT_RAM_MB);
    this.tpl = { name: pick.name, ramMb };
    return this.tpl;
  }

  private async create(): Promise<ResolvedSandbox> {
    // Ephemeral type = bounded lifecycle (auto-stop, then archive, then
    // delete) so an orphaned default box self-cleans instead of billing
    // forever. Small shape: this box is for quick agent commands; the agent
    // can always sandbox_create a bigger one explicitly.
    const tpl = await this.resolveTemplate();
    const sbx = await this.client.sandboxes.create({
      template: tpl.name,
      type: 'ephemeral',
      cpu: 1,
      ram_mb: tpl.ramMb,
      disk_gb: 2,
      auto_stop_minutes: this.opts.autoStopMinutes ?? 15,
      metadata: { [DEFAULT_TAG]: true },
    }, { waitForRunning: true, waitTimeoutMs: 60_000 });
    this.hintId = sbx.id; // seed the hint so the next call skips the scan
    return { id: sbx.id, created: true };
  }
}
