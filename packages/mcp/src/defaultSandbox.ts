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

/** A template with the NVIDIA driver, by its name: GPU_TEMPLATE_NAME in apps/api/src/gpuTemplate.ts. */
export const GPU_TEMPLATE_NAME = /^(cuda|cuda-pytorch|(own-)?cuda-pytorch-[0-9][0-9.]*-[0-9a-f]{8})$/i;

// Bounded lifecycle for a box this server manages on the agent's behalf, sent
// as explicit day counts on every create.
//
// They MUST be explicit. The old `type: 'ephemeral'` shorthand is dead: the
// column was removed (migration 0019) and the create schema has no `type`
// field, so zod strips it silently — no 400, no acknowledgement, and the
// server's own defaults apply instead. Those defaults are archive 7d / delete
// 0, and 0 means NEVER, so an auto-created box archived after a week and then
// sat in the org forever: exactly the opposite of what the tools promise the
// model.
//
// The VALUES are the published `ephemeral` preset — 15m idle, archive 7d,
// delete 30d — as documented in docs/sandboxes.md and on SandboxSpec.type.
// Sending them changes nothing about the contract; it just stops relying on a
// shorthand the server no longer reads. Shortening retention is a separate
// decision and not one the leak needs: the leak was delete=0, and any positive
// window closes it. These same constants back the public `sandbox_create`
// tool, where a shorter delete window would destroy user data earlier than the
// documentation promises.
//
// Both windows are offsets from the SAME instant, the last stop. The delete
// sweep is `state='archived' AND COALESCE(stopped_at, created_at) < NOW() - N
// days` — it does NOT measure from when the archive landed — so delete has to
// clear archive by a wide margin or a box is reaped on the first tick after it
// archives. 7 → 30 leaves three weeks of slack, which also absorbs the archive
// sweep's per-host backpressure cap (it flips at most a few boxes per tick).
//
// Archived storage bills nothing, so the long tail costs the org nothing while
// it waits.
//
// Reuse resets both clocks: starting the box re-stamps stopped_at when it next
// stops, so a box an agent keeps coming back to never approaches either window.
export const EPHEMERAL_ARCHIVE_DAYS = 7;
export const EPHEMERAL_DELETE_DAYS = 30;

/** Can a default box be reused from this state? Every state but the dead
 *  ones: running now, resumable, or in flight toward one of those. A box
 *  mid-transition (provisioning, stopping, archiving, migrating...) is still
 *  THE default box; skipping it would create a second, billed one beside it.
 *
 *  A denylist on purpose: a state this build does not know (one the API adds
 *  later) is read as "in use, wait for it" — the tool call's recovery waits it
 *  out — never as "gone", which would spawn a second billed box beside it.
 *  Only failed-* (failed-provision, failed-start), lost and deleted are out. */
const reusable = (state: string) =>
  !(state.startsWith('failed') || state === 'lost' || state === 'deleted');

/** Will this discovered box ever go away on its own?
 *
 *  `auto_delete_days = 0` means NEVER, and the column is CREATE-ONLY on the
 *  native API: `PATCH /v1/sandboxes/:id` accepts `name` and nothing else, and
 *  no other native route writes it — so a box created without a delete window
 *  can never be given one. Every default box a pre-fix build of this server
 *  created is in exactly that state, and `archived` is a reusable state, so
 *  without this gate the tagged scan re-adopts that same leaked box forever and
 *  the description promising it self-deletes stays a lie for the one population
 *  the promise was written for.
 *
 *  Refusing to ADOPT is all this does. The old box is left alone — not stopped,
 *  not deleted — because it is a real box that may hold work the user still
 *  wants; the next resolve() simply creates a correctly-configured one beside it.
 *
 *  BOTH windows have to be positive. A delete window alone is not enough: the
 *  sweep only touches rows in `archived`, and `auto_archive_days = 0` is an
 *  explicit never-auto-archive opt-out, so a box with archive 0 / delete 7
 *  never reaches the state its own delete window is waiting for. Checking the
 *  delete side alone would adopt exactly that box while promising it self-deletes.
 *
 *  Deliberately fail-OPEN when a field is absent. They are read back off the
 *  sandbox row, which the API returns under drizzle's property names
 *  (`autoArchiveDays` / `autoDeleteDays`); a control plane that answers without
 *  them at all would otherwise make EVERY resolve() create a box — unbounded
 *  spawning, the one failure this module's frozen contract exists to prevent.
 *  Only an explicit 0/null is read as "leaks forever". */
const bounded = (v: number | null | undefined) =>
  v === undefined || (typeof v === 'number' && v > 0);
const selfDeleting = (s: { autoArchiveDays?: number | null; autoDeleteDays?: number | null }) =>
  bounded(s.autoDeleteDays) && bounded(s.autoArchiveDays);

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
      if (!s.deletedAt && reusable(s.state) && isDefault(s) && selfDeleting(s)) return s;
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
        if (!isDefault(r) || !reusable(r.state) || !selfDeleting(r)) continue;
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
   *  `pt-base`, else the first ready template but a GPU one (this box has no
   *  GPU) — hardcoding `pt-base` 404s on orgs that don't have it. No ready template at all → a prescriptive error. */
  private async resolveTemplate(): Promise<{ name: string; ramMb: number }> {
    if (this.opts.template) return { name: this.opts.template, ramMb: 512 };
    if (this.tpl) return this.tpl;
    const rows = await this.client.templates.list();
    const ready = rows.filter((t) => t.state === 'ready' && !GPU_TEMPLATE_NAME.test(t.name));
    const pick = ready.find((t) => t.name === 'pt-base') ?? ready[0];
    if (!pick) {
      throw new Error('No ready template without a GPU driver in this org to auto-create a default sandbox — '
        + 'create one with sandbox_create and pass its sandbox_id, or add a template.');
    }
    // Honor the template's own default RAM (falls back to 512), floored so a
    // mis-reported tiny default can't spawn an unbootable box.
    const ramMb = Math.max(pick.defaultRamMb ?? 512, MIN_DEFAULT_RAM_MB);
    this.tpl = { name: pick.name, ramMb };
    return this.tpl;
  }

  private async create(): Promise<ResolvedSandbox> {
    // Stop → archive → DELETE, all three spelled out (see the constants above:
    // the delete window is the one the server defaults to "never", so an
    // orphaned default box only self-cleans because we send it). Small shape:
    // this box is for quick agent commands; the agent can always sandbox_create
    // a bigger one explicitly.
    const tpl = await this.resolveTemplate();
    const sbx = await this.client.sandboxes.create({
      template: tpl.name,
      cpu: 1,
      ram_mb: tpl.ramMb,
      disk_gb: 2,
      auto_stop_minutes: this.opts.autoStopMinutes ?? 15,
      auto_archive_days: EPHEMERAL_ARCHIVE_DAYS,
      auto_delete_days: EPHEMERAL_DELETE_DAYS,
      metadata: { [DEFAULT_TAG]: true },
    }, { waitForRunning: true, waitTimeoutMs: 60_000 });
    this.hintId = sbx.id; // seed the hint so the next call skips the scan
    return { id: sbx.id, created: true };
  }
}
