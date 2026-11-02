// Live cpu/ram resize (liveResize.ts, host-agent live_resize.go): the claim,
// the settlement, and the guards that keep the control plane and the host
// agreeing. Every DB and queue touch goes through LiveResizeDeps, so the whole
// money-and-capacity path runs here against an in-memory row.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resizeRunningCompute, settleLiveResize, failureOutcome, landedShape, heldShape, liveResizeDelta,
  hostSupportsLiveResize, hostLiveResizeEnabled, LIVE_RESIZE_UNSUPPORTED, LIVE_RESIZE_BUSY,
  liveResizeView, LIVE_RESIZE_STALE_MIN,
  type LiveResizeDeps, type LiveSbx, type ResizeLivePayload,
} from './liveResize';
import { OP_TAP_CLASS, policyFor } from './hostCommandPolicy';
import { isBenignCommandFailure } from './buildRetry';

const read = (p: string) => readFileSync(join(import.meta.dir, p), 'utf8');

type Row = { cpu: number; ramMb: number; state: string; hostId: string; claim: any | null };

/** A fake world: one sandbox row, one host's allocation, and a scripted host. */
function world(opts: {
  cap?: number; reserveOk?: boolean;
  host?: (p: ResizeLivePayload) => { status: 'done' | 'failed'; result?: any; errorMessage?: string } | null;
  row?: Partial<Row>;
} = {}) {
  const row: Row = { cpu: 2, ramMb: 2048, state: 'running', hostId: 'h1', claim: null, ...opts.row };
  const log: string[] = [];
  const alloc = { cpu: 0, ramMb: 0 };
  const billed: { cpu: number; ramMb: number }[] = [];
  const events: any[] = [];
  let sent: ResizeLivePayload | null = null;
  const deps: LiveResizeDeps = {
    hostMetadata: async () => ({ liveResizeV: opts.cap ?? 1 }),
    reserve: async (_h, cpu, ramMb) => {
      log.push(`reserve ${cpu}/${ramMb}`);
      if (opts.reserveOk === false) return false;
      alloc.cpu += cpu; alloc.ramMb += ramMb; return true;
    },
    release: async (_h, cpu, ramMb) => { log.push(`release ${cpu}/${ramMb}`); alloc.cpu -= cpu; alloc.ramMb -= ramMb; },
    finalize: async (s) => { log.push(`bill ${s.cpu}/${s.ramMb}`); billed.push({ cpu: s.cpu, ramMb: s.ramMb }); },
    claimRow: async (_id, hostId, from, held, claim) => {
      if (row.state !== 'running' || row.hostId !== hostId || row.cpu !== from.cpu || row.ramMb !== from.ramMb || row.claim?.inFlight) return false;
      log.push(`claim ${held.cpu}/${held.ramMb}`);
      row.cpu = held.cpu; row.ramMb = held.ramMb; row.claim = { ...claim };
      return true;
    },
    openClaim: async (_id, token) => (row.claim?.token === token && row.claim.inFlight ? { orgId: 'o', createdBy: null, diskGb: 20 } : null),
    settleRow: async (_id, token, to, outcome) => {
      if (row.claim?.token !== token || !row.claim.inFlight) return null;
      log.push(`settle ${to.cpu}/${to.ramMb}`);
      row.cpu = to.cpu; row.ramMb = to.ramMb; row.claim = { ...row.claim, ...outcome };
      return { state: row.state, hostId: row.hostId };
    },
    enqueue: async (_h, p) => { sent = p; log.push(`enqueue ${p.cpu}/${p.ramMb}`); return 'cmd_1'; },
    wait: async () => {
      const r = opts.host ? opts.host(sent!) : { status: 'done' as const, result: { cpu: sent!.cpu, ramMb: sent!.ramMb, maxCpu: 16, maxRamMb: 16384 } };
      return r ? { id: 'cmd_1', status: r.status, result: r.result ?? null, errorMessage: r.errorMessage ?? null } : null;
    },
    event: (e) => events.push(e),
    token: () => 'tok_1',
  };
  const sbx: LiveSbx = { id: 'sbx_1', orgId: 'o', hostId: 'h1', cpu: row.cpu, ramMb: row.ramMb, diskGb: 20, createdBy: null };
  return { deps, row, log, alloc, billed, events, sbx, sent: () => sent };
}

describe('pure rules', () => {
  test('a grow reserves its delta and holds the larger size; a shrink reserves nothing', () => {
    expect(liveResizeDelta({ cpu: 2, ramMb: 2048 }, { cpu: 4, ramMb: 4096 })).toEqual({ cpu: 2, ramMb: 2048 });
    expect(liveResizeDelta({ cpu: 8, ramMb: 8192 }, { cpu: 2, ramMb: 4096 })).toEqual({ cpu: 0, ramMb: 0 });
    expect(liveResizeDelta({ cpu: 2, ramMb: 8192 }, { cpu: 4, ramMb: 4096 })).toEqual({ cpu: 2, ramMb: 0 });
    expect(heldShape({ cpu: 2, ramMb: 8192 }, { cpu: 4, ramMb: 4096 })).toEqual({ cpu: 4, ramMb: 8192 });
  });

  test('what landed is clamped between the old and the requested size', () => {
    const p = { sandboxId: 's', cpu: 4, ramMb: 4096, fromCpu: 2, fromRamMb: 2048, heldCpu: 4, heldRamMb: 4096, token: 't' };
    expect(landedShape(p, 'done', { cpu: 4, ramMb: 4096 })).toEqual({ cpu: 4, ramMb: 4096, partial: false });
    expect(landedShape(p, 'done', { cpu: 3, ramMb: 4096 })).toEqual({ cpu: 3, ramMb: 4096, partial: true });
    expect(landedShape(p, 'done', { cpu: 99, ramMb: 1 })).toEqual({ cpu: 4, ramMb: 2048, partial: true });
    expect(landedShape(p, 'done', {})).toEqual({ cpu: 4, ramMb: 4096, partial: false });
    expect(landedShape(p, 'failed', null)).toEqual({ cpu: 2, ramMb: 2048, partial: true });
  });

  test('host capability comes from register metadata and absent means no', () => {
    expect(hostSupportsLiveResize({ liveResizeV: 1 })).toBe(true);
    expect(hostSupportsLiveResize({ netPolicyV: 3 })).toBe(false);
    expect(hostSupportsLiveResize(null)).toBe(false);
  });

  test('live resize is on only where the host boots with headroom: PT_LIVE_RESIZE all, or root for a root-volume box', () => {
    // The agent implements the op, the flag is at its default: off.
    expect(hostLiveResizeEnabled({ liveResizeV: 1 }, false)).toBe(false);
    expect(hostLiveResizeEnabled({ liveResizeV: 1, liveResizeBoot: 'off' }, true)).toBe(false);
    expect(hostLiveResizeEnabled({ liveResizeV: 1, liveResizeBoot: 'all' }, false)).toBe(true);
    expect(hostLiveResizeEnabled({ liveResizeV: 1, liveResizeBoot: 'root' }, true)).toBe(true);
    expect(hostLiveResizeEnabled({ liveResizeV: 1, liveResizeBoot: 'root' }, false)).toBe(false);
    // A mode with no agent that implements the op is not enough.
    expect(hostLiveResizeEnabled({ liveResizeBoot: 'all' }, false)).toBe(false);
    expect(hostLiveResizeEnabled(null, true)).toBe(false);
  });

  test('host refusals map onto the answers /resize gives', () => {
    expect(failureOutcome(LIVE_RESIZE_UNSUPPORTED + 'cpu 8 is above this boot\'s maximum of 4'))
      .toEqual({ ok: false, code: 'live_resize_unsupported', reason: "cpu 8 is above this boot's maximum of 4" });
    expect(failureOutcome('unknown op: sandbox.resize_live')).toMatchObject({ code: 'live_resize_unsupported' });
    expect(failureOutcome(LIVE_RESIZE_BUSY + 'x')).toMatchObject({ code: 'operation_in_progress' });
    expect(failureOutcome('sandbox sbx_1 not running on this host')).toMatchObject({ code: 'operation_in_progress' });
    expect(failureOutcome('resize_live: ch-remote resize: boom')).toMatchObject({ code: 'live_resize_failed' });
  });
});

describe('resizeRunningCompute', () => {
  test('a grow bills the old size, reserves the delta, and lands the new size', async () => {
    const w = world();
    const r = await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(r).toMatchObject({ ok: true, cpu: 4, ramMb: 4096, partial: false, maxCpu: 16, maxRamMb: 16384 });
    // Order is the contract: bill at the OLD size before the row moves.
    expect(w.log).toEqual(['reserve 2/2048', 'bill 2/2048', 'claim 4/4096', 'enqueue 4/4096', 'settle 4/4096']);
    expect(w.alloc).toEqual({ cpu: 2, ramMb: 2048 });
    expect(w.row).toMatchObject({ cpu: 4, ramMb: 4096 });
    expect(w.row.claim).toMatchObject({ inFlight: false, partial: false });
    expect(w.sent()).toEqual({ sandboxId: 'sbx_1', cpu: 4, ramMb: 4096, fromCpu: 2, fromRamMb: 2048, heldCpu: 4, heldRamMb: 4096, token: 'tok_1' });
    expect(w.events[0]).toMatchObject({ kind: 'vm_resized_live', severity: 'info' });
  });

  test('a shrink holds the old size until it lands, then bills it and gives it back', async () => {
    const w = world({ row: { cpu: 8, ramMb: 8192 } });
    const r = await resizeRunningCompute(w.sbx, 2, 4096, w.deps);
    expect(r).toMatchObject({ ok: true, cpu: 2, ramMb: 4096 });
    expect(w.log).toEqual(['claim 8/8192', 'enqueue 2/4096', 'bill 8/8192', 'settle 2/4096', 'release 6/4096']);
    expect(w.alloc).toEqual({ cpu: -6, ramMb: -4096 }); // relative: the host gets 6 vCPU / 4 GB back
  });

  test('a memory shrink that lands partly bills and keeps what the guest still has', async () => {
    const w = world({
      row: { cpu: 2, ramMb: 8192 },
      host: () => ({ status: 'done', result: { cpu: 2, ramMb: 6144, partial: true } }),
    });
    const r = await resizeRunningCompute(w.sbx, 2, 4096, w.deps);
    expect(r).toMatchObject({ ok: true, ramMb: 6144, requestedRamMb: 4096, partial: true });
    expect(w.row.ramMb).toBe(6144);
    expect(w.log.at(-1)).toBe('release 0/2048');
  });

  test('a grow that lands partly returns the unused reservation', async () => {
    const w = world({ host: () => ({ status: 'done', result: { cpu: 3, ramMb: 4096 } }) });
    const r = await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(r).toMatchObject({ ok: true, cpu: 3, partial: true });
    expect(w.alloc).toEqual({ cpu: 1, ramMb: 2048 });
    expect(w.row.cpu).toBe(3);
  });

  test('a host without the op is refused before anything is reserved', async () => {
    const w = world({ cap: 0 });
    const r = await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(r).toMatchObject({ ok: false, code: 'live_resize_unsupported' });
    expect(w.log).toEqual([]);
  });

  test('a VM past its boot maximum puts everything back where it was', async () => {
    const w = world({ host: () => ({ status: 'failed', errorMessage: LIVE_RESIZE_UNSUPPORTED + "cpu 32 is above this boot's maximum of 16" }) });
    const r = await resizeRunningCompute(w.sbx, 32, 2048, w.deps);
    expect(r).toEqual({ ok: false, code: 'live_resize_unsupported', reason: "cpu 32 is above this boot's maximum of 16" });
    expect(w.row).toMatchObject({ cpu: 2, ramMb: 2048 });
    expect(w.alloc).toEqual({ cpu: 0, ramMb: 0 });
    // The held seconds are billed at the held size, then the old size resumes.
    expect(w.billed).toEqual([{ cpu: 2, ramMb: 2048 }, { cpu: 32, ramMb: 2048 }]);
    expect(w.events).toEqual([]); // a fallback, not an incident
  });

  test('no room on the host is a 503 and nothing changes', async () => {
    const w = world({ reserveOk: false });
    const r = await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(r).toMatchObject({ ok: false, code: 'capacity' });
    expect(w.log).toEqual(['reserve 2/2048']);
    expect(w.row.cpu).toBe(2);
  });

  test('a concurrent resize loses the claim and returns its reservation', async () => {
    const w = world({ row: { claim: { token: 'other', inFlight: true } } });
    const r = await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(r).toMatchObject({ ok: false, code: 'operation_in_progress' });
    expect(w.alloc).toEqual({ cpu: 0, ramMb: 0 });
    expect(w.row.cpu).toBe(2);
  });

  test('a request that stops waiting leaves the claim for /commands/complete', async () => {
    const w = world({ host: () => null });
    const r = await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(r).toMatchObject({ ok: false, code: 'live_resize_pending' });
    expect(w.row).toMatchObject({ cpu: 4, ramMb: 4096 }); // held
    expect(w.row.claim.inFlight).toBe(true);
    // The completion arrives later, and settles it exactly once.
    const cmd = { hostId: 'h1', sandboxId: 'sbx_1', payload: w.sent() };
    await settleLiveResize(cmd, 'done', undefined, { cpu: 4, ramMb: 4096 }, w.deps);
    await settleLiveResize(cmd, 'done', undefined, { cpu: 4, ramMb: 4096 }, w.deps);
    expect(w.log.filter((l) => l.startsWith('settle'))).toEqual(['settle 4/4096']);
    expect(w.row.claim.inFlight).toBe(false);
  });

  test('a box that stopped mid-resize keeps the size its VM had and returns nothing twice', async () => {
    const w = world({ host: () => { w.row.state = 'stopped'; return { status: 'done', result: { cpu: 3, ramMb: 4096 } }; } });
    await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(w.row.cpu).toBe(3);
    // /stop released the box at its row size; the settle must not release again.
    expect(w.log.some((l) => l.startsWith('release'))).toBe(false);
  });

  test('a stop still in flight when the shrink settles releases only the landed size, so the settle gives back the rest', async () => {
    // Seen on a dev host (2026-10-30): 8c/32g -> 2c/4g live, /stop 1 s later.
    // The settle saw 'stopping' and released nothing; the stop then released
    // the row's (landed) size: 6 vCPU / 28 GB stayed reserved until the
    // reconciler's recompute.
    const w = world({ host: () => { w.row.state = 'stopping'; return { status: 'done', result: { cpu: 2, ramMb: 2048 } }; } });
    w.sbx.cpu = 4; w.sbx.ramMb = 4096; w.row.cpu = 4; w.row.ramMb = 4096;
    await resizeRunningCompute(w.sbx, 2, 2048, w.deps);
    expect(w.row).toMatchObject({ cpu: 2, ramMb: 2048 });
    expect(w.log).toContain('release 2/2048');
  });

  test('an enqueue that throws reverts the claim and the reservation', async () => {
    const w = world();
    w.deps.enqueue = async () => { throw new Error('db down'); };
    const r = await resizeRunningCompute(w.sbx, 4, 4096, w.deps);
    expect(r).toMatchObject({ ok: false, code: 'live_resize_failed' });
    expect(w.row).toMatchObject({ cpu: 2, ramMb: 2048 });
    expect(w.alloc).toEqual({ cpu: 0, ramMb: 0 });
  });
});

describe('liveResizeView', () => {
  const now = Date.parse('2026-10-30T12:00:00Z');
  const range = { maxCpu: 32, minRamMb: 16384, maxRamMb: 131072, at: '2026-10-30T11:59:40Z' };
  const row = (meta: Record<string, unknown>, state = 'running') => ({ state, cpu: 16, ramMb: 65536, metadata: meta });

  test('a running box shows the range its host reported', () => {
    expect(liveResizeView(row({ liveResizeRange: range }), now)).toEqual({
      min_cpu: 1, max_cpu: 32, min_ram_mb: 16384, max_ram_mb: 131072, supported: true, in_flight: null, as_of: '2026-10-30T11:59:40.000Z',
    });
  });

  test('held to what /resize accepts: template minimums, schema and org caps', () => {
    const v = liveResizeView(row({ liveResizeRange: range }), now, { minCpu: 2, minRamMb: 4096, maxCpu: 16, maxRamMb: 65536 });
    expect(v).toMatchObject({ min_cpu: 2, max_cpu: 16, min_ram_mb: 16384, max_ram_mb: 65536 });
    // A template minimum above the floor raises the floor; never above where the box is.
    expect(liveResizeView(row({ liveResizeRange: range }), now, { minRamMb: 32768 })).toMatchObject({ min_ram_mb: 32768 });
    expect(liveResizeView(row({ liveResizeRange: range }), now, { minRamMb: 99999 })).toMatchObject({ min_ram_mb: 65536 });
    expect(liveResizeView(row({ liveResizeRange: range }), now, { maxCpu: 8 })).toMatchObject({ max_cpu: 16 });
  });

  test('nothing for a stopped box, a stale report, or one from before this boot', () => {
    expect(liveResizeView(row({ liveResizeRange: range }, 'stopped'), now)).toBeNull();
    expect(liveResizeView(row({ liveResizeRange: { ...range, at: '2026-10-30T11:40:00Z' } }), now)).toBeNull();
    expect(liveResizeView(row({ liveResizeRange: range, last_start: { at: '2026-10-30T11:59:50Z' } }), now)).toBeNull();
    expect(liveResizeView(row({}), now)).toBeNull();
    expect(liveResizeView(row({ liveResizeRange: { ...range, maxCpu: 'x' } }), now)).toBeNull();
  });

  test('never another boot\'s range: another host, or reported before this boot was billable', () => {
    const r = { ...range, hostId: 'host_a' };
    expect(liveResizeView({ ...row({ liveResizeRange: r }), hostId: 'host_b' }, now)).toBeNull();
    expect(liveResizeView({ ...row({ liveResizeRange: r }), hostId: 'host_a' }, now)?.max_cpu).toBe(32);
    expect(liveResizeView({ ...row({ liveResizeRange: r }), hostId: 'host_a', billableSince: '2026-10-30T11:59:50Z' }, now)).toBeNull();
    expect(liveResizeView({ ...row({ liveResizeRange: r }), hostId: 'host_a', billableSince: new Date('2026-10-30T11:59:00Z') }, now)).not.toBeNull();
  });

  test('a box booted without headroom says so', () => {
    const v = liveResizeView({ state: 'running', cpu: 16, ramMb: 65536, metadata: { liveResizeRange: { maxCpu: 16, minRamMb: 65536, maxRamMb: 65536, at: range.at } } }, now);
    expect(v?.supported).toBe(false);
  });

  test('an open claim shows where it is going', () => {
    const v = liveResizeView(row({ liveResizeRange: range, liveResize: { inFlight: true, requested: { cpu: 16, ramMb: 32768 } } }), now);
    expect(v?.in_flight).toEqual({ cpu: 16, ram_mb: 32768 });
  });

  test('the claim outlives the command that holds it', () => {
    expect(LIVE_RESIZE_STALE_MIN * 60).toBeGreaterThan(policyFor('sandbox.resize_live').visibilityTimeoutS);
  });

  test('callers cannot forge the claim or the range', () => {
    const src = read('api/sandboxes.ts');
    const strip = src.slice(src.indexOf('export function stripReservedMetadata'), src.indexOf('const CreateBody'));
    expect(strip.includes('liveResize:')).toBe(true);
    expect(strip.includes('liveResizeRange:')).toBe(true);
  });
});

describe('wiring', () => {
  test('the refusal prefixes are byte-identical on both sides', () => {
    const go = read('../../../hosts/host-agent/cmd/host-agent/live_resize.go');
    expect(go.includes(`const liveResizeUnsupported = ${JSON.stringify(LIVE_RESIZE_UNSUPPORTED)}`)).toBe(true);
    expect(go.includes(`const liveResizeBusy = ${JSON.stringify(LIVE_RESIZE_BUSY)}`)).toBe(true);
    expect(read('../../../hosts/host-agent/cmd/host-agent/main.go').includes('"liveResizeV":    liveResizeWireVersion')).toBe(true);
  });

  test('resize_live is a TAP-less, never-redelivered op, wired end to end', () => {
    expect(OP_TAP_CLASS['sandbox.resize_live']).toBe('no-tap');
    expect(policyFor('sandbox.resize_live')).toMatchObject({ maxAttempts: 1 });
    expect(policyFor('sandbox.resize_live').visibilityTimeoutS).toBeGreaterThan(40);
    expect(read('../../../hosts/host-agent/cmd/host-agent/main.go').includes('case "sandbox.resize_live":')).toBe(true);
    expect(read('../../../hosts/invm-agent/cmd/invm-agent/main.go').includes('case "cpu_online":')).toBe(true);
    expect(read('api/hosts.ts').includes("origCmd?.op === 'sandbox.resize_live'"), 'completion settles the resize').toBe(true);
  });

  test('a refusal the caller falls back from is benign, a hypervisor failure is not', () => {
    expect(isBenignCommandFailure('sandbox.resize_live', LIVE_RESIZE_UNSUPPORTED + 'x')).toBe(true);
    expect(isBenignCommandFailure('sandbox.resize_live', LIVE_RESIZE_BUSY + 'x')).toBe(true);
    expect(isBenignCommandFailure('sandbox.resize_live', 'sandbox sbx_1 not running on this host')).toBe(true);
    expect(isBenignCommandFailure('sandbox.resize_live', 'resize_live: ch-remote resize --cpus 4: exit status 1')).toBe(false);
  });

  test('warm-pool builders boot without headroom', () => {
    const baker = read('seedBaker.ts');
    const i = baker.indexOf('op: "sandbox.create"');
    expect(baker.slice(i, baker.indexOf('}, tx);', i)).includes('liveResize: false')).toBe(true);
  });

  test('/resize tries a running box live before any stopped-box path', () => {
    const sbx = read('api/sandboxes.ts');
    const h = sbx.slice(sbx.indexOf(".post('/:id/resize'"), sbx.indexOf('// ── snapshots ──'));
    const live = h.indexOf('resizeRunningCompute(');
    expect(live).toBeGreaterThan(-1);
    // The tier cap and the org pool apply to a live resize as to any other.
    expect(h.indexOf('overSpecCap(')).toBeLessThan(live);
    expect(h.indexOf('poolViolation(')).toBeLessThan(live);
    expect(h.indexOf('creditGateBlockReason(')).toBeLessThan(live);
    expect(live).toBeLessThan(h.indexOf('if (rootVol) {'));
    expect(live).toBeLessThan(h.indexOf("SET state = 'starting'"));
    expect(h.includes("action: 'stop_then_resize'"), 'an unsupported live resize tells the client what to do').toBe(true);
    expect(h.includes("applies_at: 'now'")).toBe(true);
  });
});
