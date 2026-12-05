// How many browsers this region can place now, host by host: the room half of GET
// /v1/browsers/limits `available` (limits.ts takes the smaller of this and the org's pool).
//
// The scheduler admits a create only on ONE host that has room for the whole of it (scheduler.ts
// allocationStatement, the candidate WHERE). Free room split across hosts places nothing. On Dev
// (2026-12-03 23:55-00:07 UTC) the limits said 14 browsers were available while 4 of 6 creates
// were refused 503 capacity ("no host has enough free memory"): `available` came from the org's
// pool alone, cap minus what the org holds, and never looked at a host.
//
// So each host the scheduler would consider for a browser create counts the browsers it takes on
// its own, and the region's answer is their sum. A host is considered when it is
//   - ready, in the general pool (a browser names no pool, so it never reaches a dedicated one),
//     heartbeating within 30 s, and through the placement health gate (cpu-refuse, memory, VM
//     slice, control-plane reach, live disk, load, cordon: scheduler.ts hostHealthGate);
//   - able to run a microVM and to boot the browser template's guest kernel, and in the
//     template's region, as the create of a browser that names no region asks for.
// On each such host, browsers fit while every per-placement check still passes (a host without
// room for one counts 0):
//   min(free vCPU × cpu_alloc_ratio / browser vCPU,
//       free RAM × the pool's RAM ratio / browser RAM,
//       free disk / browser disk,
//       the over-provision guard's room for more browser rootfs).
// The measured gates (cpu_used_pct and the rest) only say whether a host takes work now, not how
// much more, so a host under them counts by its allocation room. Everything else the scheduler
// weighs for a create (template locality, the lottery) orders hosts and refuses none.
//
// Only totals leave this module: the limits never say how many hosts there are or where.

import { and, desc, eq, isNull, like, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, templates } from '../db/schema';
import {
  cpuAllocRatio, diskOverProvisionRoomBytes, hostHealthGate, hostRunnerKindGate,
  incomingRootfsCeiling, pgTextArray, ramAllocRatioSql,
} from '../scheduler';
import { guestKernelGate } from '../guestKernel';
import { GENERAL_POOL } from '../hostPools';
import { DEFAULT_RUNTIME } from '../runtimes';
import { normalizeToPublicRegion, resolveRegionToDatacenters } from '../regions';
import { servedHere } from '../crossRegionProxy';
import { BROWSER_SANDBOX, BROWSER_TEMPLATE, BROWSER_TEMPLATE_PREFIXES } from './image';

type Exec = { execute: (q: any) => Promise<any> };
type Size = { cpu: number; ram_mb: number; disk_gb: number };

/** One considered host's room: allocation headroom (negative when over-allocated), and the
 *  over-provision guard's bytes (null: the host ships no disk size, and the guard lets it be). */
export type HostRoom = { cpu: number; ramMb: number; diskGb: number; rootfsBytes: number | null };

/** What a browser's rootfs costs the over-provision guard: charged at placement, committed once placed. */
export type RootfsCost = { incomingBytes: number; committedBytes: number };

/** Which hosts a browser create may land on: the template's region (null: anywhere) and guest kernel. */
export type BrowserScope = { datacenters: string[] | null; guestKernel: string | null; rootfs: RootfsCost };

/**
 * What a placed sandbox commits to the over-provision guard, as the guard's own sum reads its row
 * (scheduler.ts committedRootfsBytes): GREATEST(COALESCE(template size, the worst case), disk).
 * Only a missing size is the worst case; a recorded 0 commits the disk, as GREATEST does. (Not
 * incomingRootfsCeiling, which takes any size that is not positive for the worst case.)
 */
export function committedRootfs(diskGb: number, templateSizeBytes: number | null | undefined): number {
  return templateSizeBytes === null || templateSizeBytes === undefined
    ? incomingRootfsCeiling(diskGb)
    : Math.max(Math.floor(diskGb) * 1073741824, templateSizeBytes);
}

/** Browsers of `size` one host takes, one placement after another. */
export function browsersOnHost(room: HostRoom, size: Size, rootfs: RootfsCost): number {
  let n = Math.min(Math.floor(room.cpu / size.cpu), Math.floor(room.ramMb / size.ram_mb), Math.floor(room.diskGb / size.disk_gb));
  if (room.rootfsBytes !== null) {
    // The k-th placement passes while rootfsBytes - (k - 1) × committed >= incoming
    // (scheduler.ts diskOverProvisionRoomBytes).
    n = Math.min(n, room.rootfsBytes < rootfs.incomingBytes ? 0
      : Math.floor((room.rootfsBytes - rootfs.incomingBytes) / rootfs.committedBytes) + 1);
  }
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

/** Browsers the region takes: each host's own count, summed. */
export function browsersAcrossHosts(rooms: readonly HostRoom[], size: Size, rootfs: RootfsCost): number {
  return rooms.reduce((sum, r) => sum + browsersOnHost(r, size, rootfs), 0);
}

/**
 * The scope of a browser create that names no region: the newest ready browser template's
 * region (sandboxes.ts effectiveRegion) and guest kernel. A template region another control plane
 * serves is that region's to answer; here it is this region's hosts, as before.
 */
export async function browserScope(ex: Pick<typeof db, 'select'> = db): Promise<BrowserScope> {
  const [t] = await ex.select({ region: templates.region, guestKernel: templates.guestKernel, sizeBytes: templates.totalSizeBytes })
    .from(templates)
    .where(and(isNull(templates.orgId), eq(templates.state, 'ready'),
      or(eq(templates.name, BROWSER_TEMPLATE), ...BROWSER_TEMPLATE_PREFIXES.map((p) => like(templates.name, `${p}%`)))))
    .orderBy(sql`CASE WHEN ${templates.name} = ${BROWSER_TEMPLATE} THEN 0 ELSE 1 END`, desc(templates.createdAt))
    .limit(1);
  const region = normalizeToPublicRegion(t?.region);
  return {
    datacenters: region && servedHere(region) ? resolveRegionToDatacenters(region) : null,
    guestKernel: t?.guestKernel ?? null,
    // The create charges the worst case for the box it places (its template size is not passed),
    // and the box then commits its template's size or its disk, whichever is larger.
    rootfs: { incomingBytes: incomingRootfsCeiling(BROWSER_SANDBOX.disk_gb), committedBytes: committedRootfs(BROWSER_SANDBOX.disk_gb, t?.sizeBytes) },
  };
}

/**
 * The room of every host a browser create in `scope` would consider now (the header lists the
 * gates). The allocation checks and the over-provision guard are not filtered here: a host without
 * room for one browser counts 0 in browsersOnHost, by the same comparisons.
 */
export async function browserHostRooms(ex: Exec, scope: BrowserScope): Promise<HostRoom[]> {
  const rows = await ex.execute(sql`
    SELECT (cpu_total * ${cpuAllocRatio()}::float8 - cpu_allocated)::float8 AS cpu_room,
           (ram_total_mb * ${ramAllocRatioSql()} - ram_allocated_mb)::float8 AS ram_room,
           (disk_total_gb - disk_allocated_gb)::float8 AS disk_room,
           ${diskOverProvisionRoomBytes()}::float8 AS rootfs_room
      FROM ${hosts}
     WHERE state = 'ready'
       AND ${hosts.pool} = ${GENERAL_POOL}
       AND extract(epoch from now() - last_heartbeat) < 30
       AND ${hostHealthGate()}
       AND ${hostRunnerKindGate(DEFAULT_RUNTIME)}
       AND ${guestKernelGate(scope.guestKernel)}
       AND ${scope.datacenters ? sql`region = ANY(${pgTextArray(scope.datacenters)}::text[])` : sql`true`}
       AND (gpu_total - gpu_allocated) >= 0`) as any;
  const list: any[] = Array.isArray(rows) ? rows : (rows?.rows ?? []);
  return list.map((r) => ({
    cpu: Number(r.cpu_room), ramMb: Number(r.ram_room), diskGb: Number(r.disk_room),
    rootfsBytes: r.rootfs_room === null || r.rootfs_room === undefined ? null : Number(r.rootfs_room),
  }));
}

/** Browsers of the default size this region can place now: what limits.ts caps by the org's pool. */
export async function regionBrowserRoom(ex: Exec = db, scope?: BrowserScope): Promise<number> {
  const s = scope ?? await browserScope();
  return browsersAcrossHosts(await browserHostRooms(ex, s), BROWSER_SANDBOX, s.rootfs);
}
