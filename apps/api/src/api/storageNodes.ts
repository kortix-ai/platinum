// Storage-node registry and machine enrollment.
//
// This is the node identity, enrollment and lifecycle layer for a fleet of
// dedicated read-accelerator machines. It is a deliberate mirror of
// cacheNodes.ts — discovery mint -> inventory -> admin plan approval -> install
// -> register -> heartbeat — because that flow has already been argued through,
// attacked and fixed once, and a second, subtly-different enrollment protocol
// in the same control plane is how one of them ends up with the older set of
// guards.
//
// A STORAGE NODE IS A DISPOSABLE READ ACCELERATOR (ADR-002). It holds no
// authoritative state and no un-shipped writes. Object storage remains the
// authority for every byte a node serves, so losing a node — all of them, at
// once — is a latency event and never a data-loss one. That is a property of
// the design, not of the operations around it, and it is what licenses
// everything unusual in this file: DELETE is unconditional, drain has nothing
// to flush, and no row here is anybody's only copy of anything.
//
// What that forbids, permanently: an unshipped-byte counter, a ship ledger, a
// write watermark, a durability or acknowledgement field, or any route that
// refuses to retire a node because of what it is holding. The first of those to
// appear turns node loss into a data question, and there is a test
// (storageNodes.disposable.test.ts) that fails if one does.
//
// WHICH read-accelerator service runs on an enrolled node is not decided here.
// It appears only as an opaque `service_kind` string: approved by an admin in
// the enrollment plan, re-asserted by the box at register, stored on the row,
// and matched at placement time. Nothing in this file knows what any particular
// value of it means, and nothing should have to.
//
// Security boundaries:
//   - storage nodes are NOT compute hosts and can never be scheduler candidates;
//   - stok_ enrollment credentials are single-use and stored only as SHA-256;
//   - the returned pt_live_ credential is node-scoped and is accepted only by
//     storageConfinement's register/enrollment/heartbeat allow-list;
//   - topology (endpoint, capacity, zone, failure domain, service kind) is
//     bound ONLY by an audited admin approval, never self-reported at register;
//   - THE CONTROL PLANE NEVER DIALS A NODE. Every fact about a node arrives on
//     its own heartbeat and every instruction leaves in that heartbeat's
//     response. There is no outbound HTTP in this file and there must not be:
//     a CP that polls its fleet has to be reachable to it, has to time out, and
//     turns one unreachable box into a slow control plane for everyone;
//   - no installer command containing a secret and no query-string secret is
//     produced by these routes.

import { Hono } from 'hono';
import { z } from 'zod';
import { ulid } from 'ulid';
import { isIP } from 'node:net';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { apiKeys, storageNodeBootstrapTokens, storageNodes } from '../db/schema';
import { b32, sha256Hex } from '../crypto';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { audit } from '../audit';
import { authCacheKey, evict } from '../authCache';
import { clientIpFromHeaders } from '../rateLimit';
import { cfgBool, cfgNumber, K } from '../config';
import { storageNodeDepoolDecision, storageNodeStateAfterBeat, invalidateStorageTopology } from '../storageNodeTopology';
import {
  STORAGE_NODE_ADMIN_SETTABLE_STATES,
  storageNodeCanTransition,
  storageNodeShouldServeData,
} from '../storageNodeState';
import { STORAGE_NODE_STALE_AFTER_MS } from '../storageNodeStaleWatch';
import { juicefsEnvironmentEnabled } from '../juicefsEnvironment';

const TOKEN_TTL_S = 24 * 60 * 60;
const TOKEN_MAX_TTL_S = 7 * 24 * 60 * 60;

// One explicit product ceiling, shared with the storage-agent and the
// installer. A petabyte admits every single-box configuration that exists and
// still rejects an impossible enrollment claim before a one-time token can be
// minted or consumed. It is NOT a fleet total — it is what one node may claim.
export const STORAGE_NODE_MAX_CAPACITY_BYTES = 1_000_000_000_000_000;
export const STORAGE_NODE_CAPACITY_SCHEMA = z.number().int().positive().max(STORAGE_NODE_MAX_CAPACITY_BYTES);
/**
 * The smallest capacity a node may be enrolled with. Mirrors the installer's
 * STORAGE_MIN_CAPACITY_BYTES, which is the floor its plan-field gate already
 * applies to a typed capacity_bytes; installStorageNodeSh.guards.test.ts pins
 * the two together. It matters on the max path, where the number is computed
 * rather than typed and a technically-positive pool of a few kilobytes must
 * refuse rather than enroll.
 */
export const STORAGE_NODE_MIN_CAPACITY_BYTES = 1_000_000;
/**
 * The sentinel an approval sends in place of a number to mean "claim this
 * machine's usable maximum". It is resolved to an integer HERE, from the
 * inventory the box already reported, and the box resolves it again from live
 * free space when it applies the plan — the two land on the same integer by
 * construction (see usableDirectoryCapacityBytes).
 */
export const STORAGE_NODE_CAPACITY_MAX = 'max' as const;

// A plan approved against a token about to expire strands a half-prepared
// disk: the box re-verifies the fingerprint and formats, which can take longer
// than a token's last few minutes, and a dead credential mid-format is worse
// than refusing the approval and asking for a re-mint.
const MIN_PLAN_TTL_MS = 15 * 60 * 1000;

// The only shape a plan may address a disk by. /dev/sdX and /dev/nvmeXnY are
// not stable across reboots — a plan naming one would silently point at a
// different physical disk after the box's next boot.
const DEVICE_BY_ID_RE = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:+-]+$/;
// An md array is addressed by the UUID of the array itself. `md-name-*` links
// carry the hostname, so a rename re-points them; they are deliberately not
// accepted.
const MD_BY_ID_PREFIX = '/dev/disk/by-id/md-';

export function isMdDeviceByIdPath(byId: string): boolean {
  return byId.startsWith(MD_BY_ID_PREFIX);
}

/**
 * What an array's members ARE, as one canonical string: sorted, de-duped and
 * joined. The control plane derives it from the inventory the box reported and
 * the box re-derives it from live sysfs, so the two are compared verbatim
 * rather than by a set-equality rule each side implements slightly differently.
 */
export function deviceMemberIds(members: unknown): string {
  if (!Array.isArray(members)) return '';
  const ids = members
    .map((m: any) => String(m?.id ?? m?.parent_serial ?? m?.name ?? '').trim())
    .filter((id) => id !== '');
  return [...new Set(ids)].sort().join(',');
}

// The box writes this straight into an fstab LABEL= entry; a newline or `=`
// here is fstab injection on the box's own boot config.
const FILESYSTEM_LABEL_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const DEFAULT_STORAGE_FILESYSTEM_LABEL = 'ptstore';

// Directory-mode plans address a subdirectory of an already-mounted filesystem
// instead of a disk. `mount`/`data_root` both get written into shell on the box
// (`install -d`, a systemd drop-in), so the same no-surprises charset
// discipline applies: absolute, no whitespace. `..` is checked separately
// because one regex for "absolute, no whitespace, no .. segment" is unreadable.
const ABSOLUTE_PATH_RE = /^\/[^\s]*$/;

function hasParentTraversal(p: string): boolean {
  return p.split('/').some((seg) => seg === '..');
}

function dataRootUnderMount(dataRoot: string, mount: string): boolean {
  const prefix = mount === '/' ? '/' : `${mount}/`;
  return dataRoot === mount || dataRoot.startsWith(prefix);
}

// A directory plan must be a DEDICATED subdirectory, never a mount point
// itself: pointing the data root at a mount masks whatever else lands there and
// makes "what does this node hold" unanswerable. Checked against both this
// static list of paths load-bearing for the box's own OS and, at approval time,
// every mount the box actually reported.
const DATA_ROOT_FORBIDDEN_EXACT = new Set([
  '/', '/boot', '/etc', '/home', '/var', '/usr', '/opt', '/mnt', '/dev', '/proc', '/sys', '/run', '/var/platinum',
]);

/**
 * Where the CP expects the pre-built storage-agent binary — the same layout
 * /install/source.tar.gz uses for the other agents: dropped at `<repo root>/dist/`
 * by deploy-bundle.sh, two levels above apps/api (this process's cwd).
 *
 * The binary is NOT a mint-time precondition, unlike the cache fleet's. Which
 * data service a storage node runs is decided separately, so refusing to mint
 * an enrollment token until a particular binary is on the CP would make the
 * whole subsystem unusable before that decision lands. The download route
 * re-checks and 503s, which is the check that actually protects the box.
 */
export function storageAgentBinaryPath(): string {
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  return path.join(repoRoot, 'dist', 'storage-agent');
}

/**
 * Where the box fetches the storage-agent binary from, and the digest it must
 * match.
 *
 * The URL is THIS control plane's own origin plus the stok-gated download
 * route, derived from the request the box just made rather than from
 * configuration. That is deliberate: the box is polling us at some origin it
 * can demonstrably reach, so that origin is the one address we know works for
 * it — PT_PUBLIC_API_URL is frequently a name only the outside world resolves
 * (on this rig it is literally `localhost`). An operator who fronts the CP
 * with something else overrides it explicitly.
 *
 * Spoofing the Host header buys nothing: the caller is the box, it is being
 * told where to fetch its own binary, and the sha256 it must match is computed
 * here from the file on this disk.
 */
function agentBinaryOrigin(c: any): string {
  const configured = process.env.PT_STORAGE_NODE_BINARY_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  const url = new URL(c.req.url);
  // Behind a TLS terminator the socket is http and the box dialled https.
  const forwarded = String(c.req.header('x-forwarded-proto') ?? '').split(',')[0]!.trim().toLowerCase();
  const protocol = forwarded === 'https' || forwarded === 'http' ? `${forwarded}:` : url.protocol;
  return `${protocol}//${url.host}`;
}

const AGENT_BINARY_PATH = '/internal/storage-nodes/enrollment/agent-binary';

async function agentBinaryHandoff(c: any): Promise<{ binary_url: string; binary_sha256: string } | null> {
  const binPath = storageAgentBinaryPath();
  const file = Bun.file(binPath);
  if (!(await file.exists())) return null;
  return {
    binary_url: agentBinaryOrigin(c) + AGENT_BINARY_PATH,
    binary_sha256: await agentBinarySha256(binPath, file.lastModified),
  };
}

/**
 * The object store a node fetches from on a cache miss — COORDINATES ONLY.
 *
 * Endpoint and region are configuration, not secrets, so they belong in the
 * plan: the plan is polled repeatedly by a bearer sitting on the disk of a box
 * that is not yet finished being provisioned, and nothing that appears in it
 * may be worth stealing. The access key and secret for the same bucket are
 * issued exactly once, in the register response — see
 * storageNodeUpstreamCredential.
 *
 * RESOLUTION ORDER, and why there is no PT_S3_* fallback any more.
 *
 *   1. An explicit PT_STORAGE_NODE_UPSTREAM_ENDPOINT/_REGION/_BUCKET trio wins,
 *      with _PREFIX as its key namespace. Setting only part of it resolves to
 *      nothing rather than silently completing itself from somewhere else.
 *   2. Otherwise the JuiceFS object store, when this deployment has one:
 *      PT_JUICEFS_S3_ENDPOINT/_REGION/_BUCKET, with the FILESYSTEM NAME as the
 *      prefix — CE writes every object under the formatted filesystem name, so
 *      that name, not PT_JUICEFS_S3_PREFIX's spelling of it, is the namespace.
 *   3. Otherwise nothing.
 *
 * PT_S3_* is the CAS store and it used to be step 2. That was wrong in both
 * halves: the bucket named a store the node would never be asked to serve, and
 * the prefix pinned the node to a CAS namespace — so a node enrolled to front
 * the JuiceFS store refused every request it was actually sent. CAS already has
 * its own cross-host tier delivered over the heartbeat and does not want this
 * one, so falling back to it can only ever produce a node pinned to the wrong
 * bytes. A missing configuration must be visible, not approximated.
 */
export function storageNodeUpstreamCoordinates(): { endpoint: string; region: string; bucket: string; prefix: string } | null {
  const env = (key: string): string => (process.env[key] ?? '').trim();
  const normalize = (raw: string, region: string, bucket: string, rawPrefix: string) => {
    // A bare host is accepted because PT_S3_ENDPOINT is bare in prod
    // (`s3.fr-par.scw.cloud`) and s3.ts normalises it the same way. The node
    // speaks TLS to the provider unconditionally.
    const endpoint = raw.startsWith('http') ? raw : `https://${raw}`;
    if (!endpoint.startsWith('https://')) return null;
    // The bucket and prefix the node PINS ITSELF to. The agent refuses every
    // request outside them before re-signing it with the provider credential,
    // so a node's reach is the intersection of its credential and this pin
    // rather than whatever the credential happens to allow. It is defence in
    // depth behind the scoped key, not a replacement for it.
    return { endpoint, region, bucket, prefix: rawPrefix.replace(/^\/+|\/+$/g, '') };
  };

  const explicitEndpoint = env('PT_STORAGE_NODE_UPSTREAM_ENDPOINT');
  const explicitRegion = env('PT_STORAGE_NODE_UPSTREAM_REGION');
  const explicitBucket = env('PT_STORAGE_NODE_UPSTREAM_BUCKET');
  const explicitPrefix = env('PT_STORAGE_NODE_UPSTREAM_PREFIX');
  if (explicitEndpoint || explicitRegion || explicitBucket || explicitPrefix) {
    if (!explicitEndpoint || !explicitRegion || !explicitBucket) return null;
    return normalize(explicitEndpoint, explicitRegion, explicitBucket, explicitPrefix);
  }

  if (juicefsEnvironmentEnabled()) {
    const endpoint = env('PT_JUICEFS_S3_ENDPOINT');
    const region = env('PT_JUICEFS_S3_REGION');
    const bucket = env('PT_JUICEFS_S3_BUCKET');
    const filesystemName = env('PT_JUICEFS_FILESYSTEM_NAME');
    if (endpoint && region && bucket && filesystemName) {
      return normalize(endpoint, region, bucket, filesystemName);
    }
  }
  return null;
}

/**
 * The provider credential a node uses to fetch on a cache miss.
 *
 * SECURITY POSTURE, AND WHY THE FALLBACK EXISTS. What belongs on a storage
 * node is a PREFIX-SCOPED, READ-ONLY key: scoped to the bucket prefix whose
 * objects that node is allowed to serve, and carrying NO delete permission. A
 * storage node is a disposable box on a tailnet that terminates an S3 endpoint
 * for other machines; the key it holds is the blast radius of losing it.
 *
 * PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY / _SECRET_KEY is that key, and it is the
 * pair production is expected to set. The fall back to the control plane's own
 * PT_S3_* credentials is a RIG CONVENIENCE so a node can be enrolled on a
 * development fleet where no scoped key has been cut yet — it hands the node
 * the CP's full-bucket credential, which is more authority than a storage node
 * should ever hold. The split exists so closing that gap is a configuration
 * change and not a code change. docs/internal/storage-nodes.md says the same
 * thing in the same words.
 */
export function storageNodeUpstreamCredential(): { access_key: string; secret_key: string } | null {
  const access = (process.env.PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY ?? process.env.PT_S3_ACCESS_KEY ?? '').trim();
  const secret = (process.env.PT_STORAGE_NODE_UPSTREAM_SECRET_KEY ?? process.env.PT_S3_SECRET_KEY ?? '').trim();
  if (!access || !secret) return null;
  return { access_key: access, secret_key: secret };
}

/** True when the node is being handed the CP's own credential rather than a scoped one. */
export function storageNodeUpstreamCredentialIsScoped(): boolean {
  return Boolean(process.env.PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY?.trim()
    && process.env.PT_STORAGE_NODE_UPSTREAM_SECRET_KEY?.trim());
}

/**
 * `host:port`, which is what the agent binds (PT_STORAGE_LISTEN) and what the
 * installer's plan gate expects. An endpoint written without a port is a 443
 * listener, so the port is made explicit here rather than left for the box to
 * reinterpret.
 */
export function listenFromEndpoint(normalizedEndpoint: string): string {
  const u = new URL(normalizedEndpoint);
  return u.port ? u.host : `${u.host}:${effectiveEndpointPort(normalizedEndpoint)}`;
}

/**
 * The plan, in the vocabulary the box's on-box gate actually reads.
 *
 * WHY THIS IS FLAT. `extract_plan_fields` in install-storage-node.sh reads
 * every field off the TOP level of this response and charset-checks each one
 * before it reaches a root shell. The stored `plan` column is the audited
 * admin artifact and keeps its own names; this is the machine contract, and
 * the two were never the same shape — `device_by_id` against `device_path`,
 * `filesystem_label` against `fs_label`, an endpoint URL against a listen
 * address. The raw plan is still returned alongside, unchanged, so the panel
 * and an operator reading the response see exactly what was approved.
 */
function planFieldsForBox(plan: Record<string, unknown>, endpoint: string): Record<string, unknown> {
  const targetKind = plan.target_kind === 'directory' ? 'directory' : 'device';
  const common = {
    target_kind: targetKind,
    service_kind: plan.service_kind,
    listen: listenFromEndpoint(endpoint),
    // Only ever emitted as 'max'. A plan that named a number says nothing here,
    // so an installer that predates the sentinel reads the same plan it always
    // did rather than a field it would refuse.
    ...(plan.capacity_mode === 'max' ? { capacity_mode: 'max' } : {}),
  };
  if (targetKind === 'directory') {
    return { ...common, mount: plan.mount, data_root: plan.data_root };
  }
  return {
    ...common,
    device_path: plan.device_by_id,
    device_serial: plan.device_serial,
    ...(plan.filesystem_label ? { fs_label: plan.filesystem_label } : {}),
  };
}

/** Discovery-mode enrollment states, derived — never stored directly. */
export type PendingEnrollmentState = 'awaiting_inventory' | 'awaiting_plan' | 'installing' | 'failed';

export function pendingEnrollmentState(row: {
  inventory: unknown;
  plan: unknown;
  installFailed: boolean;
}): PendingEnrollmentState {
  // installFailed wins regardless of stage: a box can fail after a plan was
  // approved, and the admin panel needs that surfaced over "installing" forever.
  if (row.installFailed) return 'failed';
  if (!row.inventory) return 'awaiting_inventory';
  if (!row.plan) return 'awaiting_plan';
  return 'installing';
}

/**
 * A plan's device fingerprint must be a device the box actually reported —
 * never anything the admin panel typed free-hand. Matches on ALL identity
 * fields (by-id, serial, wwn, size, model, members): a by-id match alone would
 * let a stale plan survive a disk swap that kept the same slot path.
 */
export function inventoryPlanDevice(inventory: unknown, plan: {
  device_by_id: string; device_serial: string; device_wwn: string;
  device_size_bytes: number; device_model: string; device_members?: string[];
}): any | null {
  const devices = (inventory as any)?.devices;
  if (!Array.isArray(devices)) return null;
  const planMembers = [...new Set(plan.device_members ?? [])].sort().join(',');
  return devices.find((d: any) =>
    d?.by_id === plan.device_by_id &&
    (d?.serial ?? '') === plan.device_serial &&
    (d?.wwn ?? '') === plan.device_wwn &&
    d?.size_bytes === plan.device_size_bytes &&
    (d?.model ?? '') === plan.device_model &&
    deviceMemberIds(d?.members) === planMembers) ?? null;
}

/**
 * Why a device the box reported can never be formatted, from the box's own
 * inventory.
 *
 * The box's own phase-2 guards remain the authority and are unconditional —
 * this is defence in depth for the fact that the admin panel greying a disk out
 * is not a security boundary. Catching it here means the operator gets a 400
 * instead of a consumed token and a failed install to unpick, for a decision
 * that was answerable at approval time from data already in hand.
 */
export function inventoryDeviceBlockedReason(
  device: any,
  expectedFilesystemLabel: string = DEFAULT_STORAGE_FILESYSTEM_LABEL,
): 'is_os_disk' | 'mounted' | 'has_holders' | 'foreign_homehost' | 'has_signature' | null {
  if (device?.is_os_disk === true) return 'is_os_disk';
  if (typeof device?.mounted_at === 'string' && device.mounted_at.trim() !== '') return 'mounted';
  if (Array.isArray(device?.holders) && device.holders.length > 0) return 'has_holders';
  if (device?.foreign_homehost === true) return 'foreign_homehost';
  if (deviceCarriesForeignSignature(device, expectedFilesystemLabel)) return 'has_signature';
  return null;
}

/**
 * A filesystem or partition table already on the device that is not one of
 * ours. The carve-out mirrors the box's own re-adoption rule exactly: an ext4
 * filesystem carrying the label this plan would use is a crashed apply of ours,
 * which the box re-adopts without reformatting. Refusing that here would make
 * the control plane reject a device the box would have accepted, which is a
 * worse bug than the one being prevented.
 */
function deviceCarriesForeignSignature(device: any, expectedFilesystemLabel: string): boolean {
  const fstype = String(device?.fstype ?? '').trim();
  const partitionTable = String(device?.partition_table ?? '').trim();
  if (fstype === '' && partitionTable === '') return false;
  const label = String(device?.fs_label ?? '').trim();
  if (partitionTable === '' && fstype === 'ext4' && label !== '' && label === expectedFilesystemLabel) return false;
  return true;
}

/**
 * THE headroom rule for a directory-mode storage node, on this side of the
 * wire. One function, because there is only one rule.
 *
 *     usable = avail + ours - min_free_gib GiB - floor(size * min_free_pct/100)
 *
 * This is `usable_directory_capacity_bytes` in
 * infra/scripts/install-storage-node.sh, restated in TypeScript, and it has to
 * land on the SAME INTEGER for the same inputs: the box recomputes it from live
 * free space when it applies the plan, and a control plane that rounds the
 * other way either strands the last bytes of a pool or approves a capacity the
 * box then clamps. The shell computes the margin as q*pct + floor(r*pct/100)
 * over size = 100q + r purely to avoid overflowing a 64-bit intermediate; that
 * is exactly floor(size*pct/100), which is what Math.floor gives here.
 *
 * `ours` — bytes the node's own data root already holds — is always 0 on this
 * side: at approval time there is no node yet. The box credits it back so a
 * re-run is idempotent rather than ratcheting the capacity down.
 *
 * May return zero or a negative number: a filesystem smaller than the reserve
 * has no pool at all, and saying so is the caller's job, not a clamp to zero
 * that would read as "nothing free right now".
 */
export function usableDirectoryCapacityBytes(
  fsSizeBytes: number,
  fsAvailBytes: number,
  headroom: { minFreeGiB: number; minFreePct: number },
  oursBytes = 0,
): number {
  const reserve = headroom.minFreeGiB * 1024 ** 3;
  const margin = Math.floor((fsSizeBytes * headroom.minFreePct) / 100);
  return fsAvailBytes + oursBytes - reserve - margin;
}

/**
 * The headroom rule to apply to an inventory.
 *
 * The box REPORTS the rule it computed its own `usable_bytes` under, and that
 * report wins: the installer's two constants are static in a file served
 * byte-verbatim, so a control plane whose `limits.storage_node_min_free_*` have
 * been tuned away from the defaults would otherwise compute a number the box
 * will not reproduce — which is precisely the disagreement a max-mode approval
 * cannot afford. The configured limits are the fallback for a box that predates
 * the field, and installStorageNodeSh.guards.test.ts keeps the defaults and the
 * script's constants pinned together.
 */
export function inventoryHeadroom(inventory: unknown): { minFreeGiB: number; minFreePct: number } {
  const reported = (inventory as any)?.headroom;
  const gib = reported?.min_free_gib;
  const pct = reported?.min_free_pct;
  if (typeof gib === 'number' && Number.isFinite(gib) && gib >= 0
    && typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct < 100) {
    return { minFreeGiB: gib, minFreePct: pct };
  }
  return {
    minFreeGiB: cfgNumber(K.STORAGE_NODE_MIN_FREE_GIB),
    minFreePct: cfgNumber(K.STORAGE_NODE_MIN_FREE_PCT),
  };
}

/**
 * What a capacity_bytes of "max" resolves to for one mount of one inventory:
 * the most that filesystem can spare with BOTH reserves held back. Null when
 * the mount was never reported, is read-only, or has no pool worth enrolling.
 *
 * Deliberately recomputed from the reported size and avail rather than read
 * straight out of `filesystems[].usable_bytes`: the recompute is what PROVES
 * the two sides agree, and it is the same arithmetic the box will run again on
 * the hardware. When the box reported a usable_bytes at all, the two are equal.
 */
export function directoryCapacityMaxBytes(inventory: unknown, mount: string): number | null {
  const filesystems = (inventory as any)?.filesystems;
  const list = Array.isArray(filesystems) ? filesystems : [];
  const fs = list.find((f: any) => f?.mount === mount);
  if (!fs || fs.read_only) return null;
  const size = Number(fs.size_bytes);
  const avail = Number(fs.avail_bytes);
  if (!Number.isFinite(size) || !Number.isFinite(avail)) return null;
  const usable = usableDirectoryCapacityBytes(Math.floor(size), Math.floor(avail), inventoryHeadroom(inventory));
  if (usable < STORAGE_NODE_MIN_CAPACITY_BYTES || usable > STORAGE_NODE_MAX_CAPACITY_BYTES) return null;
  return usable;
}

/**
 * The most a box may report at register, given the plan it was approved for.
 *
 * Ordinarily the approved capacity: the box measures a filesystem it just made
 * and may land a little under, never over. For a max-mode directory plan the
 * box resolves its own number, so the bound is the reported size of the
 * filesystem the plan named instead — anything larger is not a measurement.
 */
export function registerCapacityCeiling(plan: unknown, inventory: unknown, approvedBytes: number): number {
  const p = plan as Record<string, unknown> | null;
  if (!p || p.capacity_mode !== 'max' || p.target_kind !== 'directory') return approvedBytes;
  const filesystems = (inventory as any)?.filesystems;
  const list = Array.isArray(filesystems) ? filesystems : [];
  const fs = list.find((f: any) => f?.mount === p.mount);
  const size = Number(fs?.size_bytes);
  if (!Number.isFinite(size) || size <= 0) return approvedBytes;
  return Math.max(approvedBytes, Math.floor(size));
}

/**
 * Every mount of an inventory that could host a directory-mode node, with the
 * capacity a max-mode approval would give it. This is what the panel prefills
 * the capacity field from, so the DEFAULT an operator sees is the number the
 * box will accept rather than a round number they had to invent — the stranded
 * ~130 GB on a 933 GiB root was nothing but the gap between the two.
 */
export function directoryCapacityProposals(inventory: unknown): Array<{ mount: string; capacity_bytes: number }> {
  const filesystems = (inventory as any)?.filesystems;
  const list = Array.isArray(filesystems) ? filesystems : [];
  const out: Array<{ mount: string; capacity_bytes: number }> = [];
  for (const fs of list) {
    const mount = typeof fs?.mount === 'string' ? fs.mount : null;
    if (!mount) continue;
    const capacity = directoryCapacityMaxBytes(inventory, mount);
    if (capacity !== null) out.push({ mount, capacity_bytes: capacity });
  }
  return out;
}

/**
 * Directory-mode approval checks that need the box's reported inventory. The
 * structural ones (absolute path, no `..`, under the chosen mount) already ran
 * in PlanBody's superRefine and do not need it.
 *
 * The capacity ceiling is the box's own `usable_bytes` for the chosen mount,
 * not a rule restated here. The box computes it as
 * `avail - min_free_gib - min_free_pct% of size` and will clamp to it in phase
 * 2 no matter what was approved; a second rule on this side — the 70% of
 * available this used to apply — is a different number computed from the same
 * facts, so it refused approvals the box would have accepted (on the fleet's
 * own hardware it is ~155 GiB stricter) and approved some it would have
 * clamped. Whichever direction it is wrong in, the operator is told a ceiling
 * that is not the ceiling. Only a box that predates the field falls back to the
 * old rule, which stays deliberately conservative for exactly that case.
 *
 * None of this guarantees the box accepts what is approved: it re-reads live
 * free space, and on a shared filesystem a third party can legitimately consume
 * some in between. What it buys is that an approval at the stated ceiling is
 * not stranded by arithmetic alone.
 */
export function directoryPlanIssue(
  body: { mount: string; data_root: string; capacity_bytes: number },
  inventory: unknown,
): 'mount_not_reported' | 'read_only_mount' | 'capacity_exceeds_available' | 'data_root_is_mount_point' | null {
  const filesystems = (inventory as any)?.filesystems;
  const list = Array.isArray(filesystems) ? filesystems : [];
  const fs = list.find((f: any) => f?.mount === body.mount);
  if (!fs) return 'mount_not_reported';
  if (fs.read_only) return 'read_only_mount';
  const reported = fs.usable_bytes;
  const ceiling = typeof reported === 'number' && Number.isFinite(reported) && reported >= 0
    ? Math.floor(reported)
    : Math.floor(Number(fs.avail_bytes) * 0.7);
  if (body.capacity_bytes > ceiling) return 'capacity_exceeds_available';
  const isMountPoint = DATA_ROOT_FORBIDDEN_EXACT.has(body.data_root) || list.some((f: any) => f?.mount === body.data_root);
  if (isMountPoint) return 'data_root_is_mount_point';
  return null;
}

/**
 * A stolen enrollment token must never bind an attacker-controlled endpoint
 * into the fleet. The endpoint an admin approves has to be something the box
 * itself already told the CP it can answer on: either a reported NIC address,
 * or the address the inventory POST actually arrived from (unspoofable).
 */
function endpointReportedByBox(normalizedEndpoint: string, inventory: unknown, inventorySourceIp: string | null): boolean {
  let host: string;
  try { host = new URL(normalizedEndpoint).hostname.replace(/^\[|\]$/g, ''); }
  catch { return false; }
  if (inventorySourceIp && host === inventorySourceIp) return true;
  const addresses = (inventory as any)?.addresses;
  if (!Array.isArray(addresses)) return false;
  return addresses.some((a: any) => a?.address === host);
}

/**
 * The address classes the box's own installer will actually bind.
 *
 * "The box reported it" is necessary but not sufficient: a stock cloud box
 * reports its PUBLIC address as well, and it shows up in the panel's list of
 * reported NICs as a perfectly pickable option — and the installer binds it on
 * no account. An endpoint the box is going to refuse has to be refused here,
 * at approval time, or the admin gets a plan that looks accepted and a box
 * that quietly dies half-installed.
 *
 * 100.64.0.0/10 IS accepted, and the earlier refusal of it was simply wrong
 * about the box. The installer's resolve_listen_addr does not merely tolerate
 * a tailnet address, it PREFERS one — with no --listen it discovers the
 * box's 100.64/10 NIC and binds that — and the agent's own isPrivateListenIP
 * names the range explicitly. Refusing it here meant the only address a
 * cross-datacentre fleet can actually reach each other on was unapprovable,
 * which on a tailnet-only fleet is every managed enrollment.
 *
 * Python's ipaddress does not report 100.64/10 as private and neither does any
 * RFC1918 test, so it is named explicitly on all three sides rather than
 * folded into a broader "private" notion that would also widen what else is
 * accepted. Tailscale's IPv6 range (fd7a:115c:a1e0::/48) is already covered by
 * the ULA branch.
 *
 * ULA is checked on the leading byte rather than by a textual `fc*`/`fd*` glob,
 * which would also accept a non-ULA address such as fc0::1. Refusing slightly
 * more than the box would costs an admin one re-pick; the reverse costs a
 * half-formatted disk.
 */
type EndpointHostClass = 'private' | 'loopback' | 'other';

export function classifyEndpointHost(normalizedEndpoint: string): EndpointHostClass {
  let host: string;
  try { host = new URL(normalizedEndpoint).hostname.replace(/^\[|\]$/g, '').toLowerCase(); }
  catch { return 'other'; }
  const version = isIP(host);
  if (version === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 127) return 'loopback';
    if (a === 10) return 'private';
    if (a === 192 && b === 168) return 'private';
    if (a === 172 && b! >= 16 && b! <= 31) return 'private';
    if (a === 100 && b! >= 64 && b! <= 127) return 'private'; // 100.64.0.0/10, the tailnet
    return 'other';
  }
  if (version === 6) {
    // normalizeStorageEndpoint returns URL.host, so an IPv6 literal arrives in
    // WHATWG canonical form: `0:0:0:0:0:0:0:1` has already become `::1`, and a
    // non-zero leading hextet is always written out rather than compressed away.
    if (host === '::1') return 'loopback';
    const leadingByte = host.startsWith('::') ? 0 : parseInt(host.split(':')[0]!, 16) >> 8;
    if (leadingByte === 0xfc || leadingByte === 0xfd) return 'private';
    return 'other';
  }
  // A DNS name is not something the box can bind, so it falls through to the
  // catch-all refusal exactly as the installer's own check does.
  return 'other';
}

/**
 * Is this endpoint on the tailnet — the only network every compute host in the
 * fleet is actually on?
 *
 * classifyEndpointHost answers "will the box bind it", which is a broader
 * question: 10.x, 172.16-31.x, 192.168.x and ULA are all bindable and all get
 * `private`. Reachability is the narrower one, and it is the one that has
 * already been got wrong — a node was approved at a datacentre-private address
 * that no other host had a route to, and the endpoint is NOT editable
 * afterwards (PATCH refuses it, and the installer bakes the approved host into
 * the TLS certificate's SAN), so the only repair was a full re-enrollment.
 *
 * Tailscale's ranges are 100.64.0.0/10 and fd7a:115c:a1e0::/48. Both are named
 * here rather than inferred, because "private" does not imply "routable from
 * anywhere else in this fleet".
 */
export function isTailnetEndpoint(normalizedEndpoint: string): boolean {
  let host: string;
  try { host = new URL(normalizedEndpoint).hostname.replace(/^\[|\]$/g, '').toLowerCase(); }
  catch { return false; }
  const version = isIP(host);
  if (version === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 100 && b! >= 64 && b! <= 127;
  }
  if (version === 6) {
    // WHATWG canonical form, so the first three hextets are written out
    // whenever they are non-zero — which, for this /48, they always are.
    const parts = host.split(':');
    return parts[0] === 'fd7a' && parts[1] === '115c' && parts[2] === 'a1e0';
  }
  return false;
}

/** Why an approved plan endpoint is unusable, or null when it is fine. */
export type EndpointPlanIssue = 'endpoint_loopback' | 'endpoint_not_private' | 'endpoint_not_tailnet' | null;

/**
 * The whole endpoint gate, as a pure function so every branch of it is
 * reachable without a database. The order matters: the coarser "the box will
 * never bind this" answers come first, so an admin who pasted a public address
 * is told that rather than being pointed at an opt-in flag that would not help.
 */
export function endpointPlanIssue(normalizedEndpoint: string, allowLanEndpoint: boolean): EndpointPlanIssue {
  const hostClass = classifyEndpointHost(normalizedEndpoint);
  if (hostClass === 'loopback') return 'endpoint_loopback';
  if (hostClass !== 'private') return 'endpoint_not_private';
  if (!isTailnetEndpoint(normalizedEndpoint) && !allowLanEndpoint) return 'endpoint_not_tailnet';
  return null;
}

/**
 * The port the box will actually bind, derived the way the installer derives it
 * when it splits the registered URL. An endpoint written without a port is a
 * 443 listener, not a "default" the agent is free to reinterpret.
 */
export function effectiveEndpointPort(normalizedEndpoint: string): number {
  const u = new URL(normalizedEndpoint);
  if (u.port) return Number(u.port);
  return u.protocol === 'https:' ? 443 : 80;
}

// The storage agent runs as an unprivileged service account under a unit with
// an EMPTY CapabilityBoundingSet (no CAP_NET_BIND_SERVICE, NoNewPrivileges), so
// a port below this is not something it binds slowly or badly — it cannot bind
// it at all, and crashloops. That failure would land after /register consumed
// the one-time token and created the node row, which is the single worst place
// in the flow to discover the endpoint was unusable.
const MIN_UNPRIVILEGED_PORT = 1024;

function requireAdmin(c: any) {
  const auth = c.get('auth') as AuthCtx | undefined;
  return auth?.role === 'admin' ? null : c.json({ error: 'super-admin only' }, 403);
}

/**
 * Canonicalise and validate the storage data endpoint operators pre-authorise.
 * HTTPS is valid everywhere. Plain HTTP is restricted to the local process:
 * RFC1918 and provider-private networks are still networks. Credentials, query
 * and fragment are rejected because an endpoint is configuration, never a
 * secret container.
 */
export function normalizeStorageEndpoint(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('endpoint must be an absolute http(s) URL'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('endpoint must use http or https');
  if (u.username || u.password) throw new Error('endpoint must not contain credentials');
  if (u.search || u.hash) throw new Error('endpoint must not contain query parameters or a fragment');
  if (u.pathname !== '/' && u.pathname !== '') throw new Error('endpoint must not contain a path');
  if (u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const literalLoopback = (isIP(host) === 4 && host.startsWith('127.')) || (isIP(host) === 6 && host === '::1');
    if (!literalLoopback) {
      throw new Error('plain HTTP storage endpoints are allowed only on a literal loopback IP');
    }
  }
  return `${u.protocol}//${u.host}`;
}

/**
 * The state a freshly-registered node enters.
 *
 * `joining`, not `ready`, and this is the one place this subsystem deliberately
 * does NOT mirror the cache fleet. Enrollment records an operator's intent; it
 * is not evidence the data service is reachable. A cache node registers as
 * `ready` with a null heartbeat and is kept out of topology only by a freshness
 * filter — so for thirty seconds every registered-but-dead node reads as ready
 * everywhere the state is displayed rather than joined to a heartbeat. A
 * storage node holds bytes somebody expects back; "registered" and "serving"
 * are different claims and the row says which one is true.
 */
export function storageNodeEnrollmentReadiness(): { state: 'joining'; lastHeartbeat: null } {
  return { state: 'joining', lastHeartbeat: null };
}

/**
 * The one thing wrong with this node, or null.
 *
 * Deliberately separate from `healthy`, which is a freshness question and
 * answers false for a node mid-restart — normal, and not worth an operator's
 * attention. A fault is the node telling us something is wrong that will not
 * fix itself. Ordered by what to act on first, and returns one rather than a
 * set: a node silent for ten minutes is also reporting a stale disk_healthy,
 * and listing both invites chasing the wrong one.
 */
export function storageNodeFault(
  row: { state: string; lastHeartbeat: Date | null; metadata: Record<string, unknown> | null },
  now = Date.now(),
): 'stale' | 'storage_guard' | 'disk' | 'service' | 'refusing' | 'degraded' | null {
  if (!storageNodeShouldServeData(row.state)) return null;
  const ageMs = row.lastHeartbeat ? now - row.lastHeartbeat.getTime() : Number.POSITIVE_INFINITY;
  if (ageMs >= STORAGE_NODE_STALE_AFTER_MS) return 'stale';
  const metadata = row.metadata ?? {};
  const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
  if (nonEmpty(metadata.storage_guard_error)) return 'storage_guard';
  if (metadata.disk_healthy === false) return 'disk';
  if (metadata.service_healthy === false) return 'service';
  if (nonEmpty(metadata.serve_refusal)) return 'refusing';
  // Last: the node is beating and answering, it simply carries the depool flag.
  if (row.state === 'degraded') return 'degraded';
  return null;
}

function nodeView(row: typeof storageNodes.$inferSelect) {
  const age = row.lastHeartbeat ? Math.max(0, (Date.now() - row.lastHeartbeat.getTime()) / 1000) : null;
  const usable = Math.max(0, Number(row.capacityBytes) - Number(row.reservedBytes) - Number(row.usedBytes));
  return {
    id: row.id,
    label: row.label,
    region: row.region,
    zone: row.zone,
    endpoint: row.endpoint,
    state: row.state,
    capacity_bytes: row.capacityBytes,
    reserved_bytes: row.reservedBytes,
    used_bytes: row.usedBytes,
    // Precomputed rather than left to every caller: the three-term subtraction
    // is the definition of the fleet's free space and one caller getting it
    // wrong is an over-admission nobody sees until a node is full.
    usable_bytes: usable,
    weight: row.weight,
    service_kind: row.serviceKind,
    service_version: row.serviceVersion,
    failure_domain: row.failureDomain,
    last_heartbeat: row.lastHeartbeat?.toISOString() ?? null,
    heartbeat_age_seconds: age === null ? null : Math.round(age),
    healthy: row.state === 'ready' && age !== null && age < 30,
    fault: storageNodeFault(row),
    topology_depooled: (row.metadata as Record<string, unknown> | null)?.topology_depooled === true,
    agent_version: row.agentVersion,
    // What this node is currently vouched for. An operator comparing it
    // against the node's own /statusz is the only way to see whether a
    // generation bump has actually been adopted.
    cache_generation: row.cacheGeneration,
    metadata: row.metadata,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

// ── Admin request bodies ─────────────────────────────────────────────────

// endpoint/capacity_bytes are OPTIONAL: omitting both mints a DISCOVERY token
// (the normal admin-panel flow — the box hasn't been chosen yet, so there is no
// topology to bind). Supplying both preserves a preconfigured/scripted flow.
// One without the other is refused: a partial topology claim at mint time is a
// config error, not a mode selection.
const TokenBody = z.object({
  node_id: z.string().regex(/^snode_[A-Za-z0-9_-]{8,80}$/).optional(),
  label: z.string().trim().min(1).max(120),
  region: z.string().trim().min(1).max(64),
  endpoint: z.string().trim().min(1).max(512).optional(),
  capacity_bytes: STORAGE_NODE_CAPACITY_SCHEMA.optional(),
  weight: z.number().int().min(1).max(10_000).default(100),
  ttl_seconds: z.number().int().min(60).max(TOKEN_MAX_TTL_S).default(TOKEN_TTL_S),
}).refine((b) => (b.endpoint === undefined) === (b.capacity_bytes === undefined), {
  message: 'endpoint and capacity_bytes must be supplied together, or both omitted to mint a discovery-mode token',
  path: ['endpoint'],
});

// What every plan carries regardless of how the storage is prepared. These are
// the placement inputs, and every one of them is here rather than on the
// register body for the same reason the endpoint is: a box that picks its own
// failure domain or service kind can quietly collapse a spread, or claim to run
// a service it does not.
const PlanCommon = {
  endpoint: z.string().trim().min(1).max(512),
  // A number, or the literal 'max' — "claim this machine's usable maximum".
  // The sentinel is only meaningful for a directory target (a device target is
  // formatted whole and its capacity IS the disk), and it is resolved to an
  // integer against the reported inventory before anything is stored, so a
  // plan never carries the word into the database or onto the box.
  capacity_bytes: z.union([STORAGE_NODE_CAPACITY_SCHEMA, z.literal(STORAGE_NODE_CAPACITY_MAX)]),
  // Headroom carved out of capacity that the placer will never spend. Defaults
  // to zero — a dedicated device has nothing to leave room for.
  reserved_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES).default(0),
  weight: z.number().int().min(1).max(10_000).default(100),
  // OPAQUE ON PURPOSE. See the file header: which read-accelerator service runs
  // on a storage node is decided separately, so this layer validates the shape
  // of the string and nothing about its meaning.
  //
  // Whatever it names is an ACCELERATOR, never an authority. A value here does
  // not grant a node the right to be the only place some byte lives — nothing
  // in this subsystem can grant that, because nothing in it records what a node
  // holds beyond an occupancy total.
  service_kind: z.string().trim().min(1).max(64).regex(/^[a-z0-9][a-z0-9._-]*$/,
    'service_kind must be a lowercase identifier (letters, digits, . _ -)'),
  zone: z.string().trim().min(1).max(64).optional(),
  failure_domain: z.string().trim().min(1).max(120).optional(),
  // A deliberate, audited acknowledgement that this node lives on a LAN the
  // rest of the fleet may not reach. Default false, because the endpoint is
  // frozen at approval: it is in the TLS certificate's SAN and PATCH refuses
  // to change it, so an unroutable pick costs a re-enrollment rather than an
  // edit. Single-region, single-rack deployments set it and move on.
  allow_lan_endpoint: z.boolean().default(false),
};

const PlanDeviceBody = z.object({
  target_kind: z.literal('device'),
  device_by_id: z.string().trim().max(256).regex(DEVICE_BY_ID_RE, 'device must be addressed as /dev/disk/by-id/<...> — not a bare sdX/nvmeXnY'),
  // A whole DISK is identified by serial + WWN + model + size, all required. An
  // md array has none of them: it is identified by the array UUID its by-id link
  // carries, its size, and device_members — which pins the physical disks
  // underneath and is therefore a stronger fingerprint, not a weaker one. The
  // emptiness is allowed for exactly that target; see PlanBody's superRefine.
  device_serial: z.string().trim().max(256),
  device_wwn: z.string().trim().max(256),
  device_size_bytes: z.number().int().positive().max(STORAGE_NODE_MAX_CAPACITY_BYTES),
  device_model: z.string().trim().max(256),
  device_members: z.array(z.string().trim().min(1).max(256)).max(64).optional()
    .transform((v) => (v === undefined ? undefined : [...new Set(v)].sort())),
  filesystem_label: z.string().trim().regex(FILESYSTEM_LABEL_RE).optional(),
  ...PlanCommon,
}).strict();

const PlanDirectoryBody = z.object({
  target_kind: z.literal('directory'),
  mount: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_RE, 'mount must be an absolute path'),
  data_root: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_RE, 'data_root must be an absolute path with no whitespace'),
  ...PlanCommon,
}).strict();

// target_kind defaults to 'device' when a caller omits it — the route injects
// the default before parsing. discriminatedUnion needs plain ZodObject members,
// so the cross-field structural checks are a superRefine on the union.
const PlanBody = z.discriminatedUnion('target_kind', [PlanDeviceBody, PlanDirectoryBody]).superRefine((body, ctx) => {
  // Reserved headroom is carved OUT of capacity, so it cannot be the whole of
  // it. Checked here as well as by the CHECK constraint because the constraint
  // fires at register, after the disk has been prepared, and this fires at
  // approval, before anything is touched.
  if (typeof body.capacity_bytes === 'number' && body.reserved_bytes >= body.capacity_bytes) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['reserved_bytes'],
      message: 'reserved_bytes must be less than capacity_bytes — a node whose whole budget is headroom can never be placed on',
    });
  }
  // The same check against a 'max' capacity needs the inventory to resolve the
  // number, so it is re-applied in the route once that resolution has happened.
  if (body.capacity_bytes === STORAGE_NODE_CAPACITY_MAX && body.target_kind !== 'directory') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom, path: ['capacity_bytes'],
      message: "capacity_bytes 'max' applies to a directory target only — a device target is formatted whole and its capacity is the disk",
    });
  }
  if (body.target_kind === 'device') {
    if (isMdDeviceByIdPath(body.device_by_id)) {
      if (!body.device_members || body.device_members.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['device_members'],
          message: 'an md target must name the devices its members are',
        });
      }
    } else {
      for (const field of ['device_serial', 'device_wwn', 'device_model'] as const) {
        if (body[field] === '') {
          ctx.addIssue({
            code: z.ZodIssueCode.custom, path: [field],
            message: `${field} is required for a whole-disk target; only an md array (device_by_id under ${MD_BY_ID_PREFIX}) has no serial, WWN or model of its own`,
          });
        }
      }
      if (body.device_members && body.device_members.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom, path: ['device_members'],
          message: 'device_members belongs to an md target only',
        });
      }
    }
    return;
  }
  if (body.target_kind !== 'directory') return;
  if (hasParentTraversal(body.data_root)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['data_root'], message: 'data_root must not contain a .. path segment' });
  }
  if (!dataRootUnderMount(body.data_root, body.mount)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['data_root'], message: 'data_root must be under the chosen mount' });
  }
});

const PatchBody = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  weight: z.number().int().min(1).max(10_000).optional(),
  state: z.enum(STORAGE_NODE_ADMIN_SETTABLE_STATES as unknown as [string, ...string[]]).optional(),
}).strict();

// capacity_bytes and reserved_bytes stay on this list deliberately: they have
// their own route (POST .../capacity) with their own validation and their own
// audit action, so every byte-budget change in the log has exactly one
// unambiguous shape. A generic PATCH that sometimes edits capacity and
// sometimes refuses it would make the trail worse, not better.
const STORAGE_NODE_STATIC_PATCH_FIELDS = new Set([
  'id', 'node_id', 'region', 'zone', 'endpoint', 'capacity_bytes', 'reserved_bytes', 'used_bytes',
  'service_kind', 'service_version', 'failure_domain', 'agent_version', 'metadata', 'last_heartbeat',
]);

const CapacityBody = z.object({
  capacity_bytes: STORAGE_NODE_CAPACITY_SCHEMA.optional(),
  reserved_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES).optional(),
}).strict().refine((b) => b.capacity_bytes !== undefined || b.reserved_bytes !== undefined, {
  message: 'supply capacity_bytes, reserved_bytes, or both',
});

// A raise is validated against what the node last told us about its own disk.
// Two heartbeat intervals is generous enough to survive a blip and tight enough
// that the numbers describe the box as it is now, not as it was before somebody
// filled the disk.
const CAPACITY_TELEMETRY_MAX_AGE_MS = 120_000;

/**
 * Storage modes whose filesystem belongs to this node alone, so a raise is
 * bounded by the filesystem's SIZE rather than by a fraction of its free space.
 * 'device' is such a mode by construction — the installer formatted and mounted
 * that block device for this node. 'directory' keeps the 70% rule, which is
 * exactly what that rule is for.
 */
export const WHOLE_FILESYSTEM_STORAGE_MODES = new Set(['device']);

export function storageNodeCapacityCeiling(availableBytes: number, usedBytes: number): number {
  return Math.floor(0.7 * (availableBytes + usedBytes));
}

/**
 * The ceiling a raise is validated against, from the node's own last heartbeat.
 * Returns null when the telemetry cannot support any ceiling, so the caller
 * refuses rather than guessing.
 */
export function storageNodeRaiseCeiling(
  metadata: Record<string, unknown>,
  usedBytes: number,
): { ceilingBytes: number; basis: 'filesystem_size' | 'available_fraction' } | null {
  const total = metadata.filesystem_total_bytes;
  if (WHOLE_FILESYSTEM_STORAGE_MODES.has(String(metadata.storage_mode ?? '')) &&
      typeof total === 'number' && Number.isFinite(total) && total > 0) {
    // The store will not spend the last min_free_bytes of the filesystem, so
    // they are not capacity: a budget that only fits by eating the floor ends in
    // permanent refusals once the node is full.
    const minFree = metadata.min_free_bytes;
    const floor = typeof minFree === 'number' && Number.isFinite(minFree) && minFree > 0 ? minFree : 0;
    return { ceilingBytes: Math.max(0, Math.floor(total - floor)), basis: 'filesystem_size' };
  }
  const available = metadata.filesystem_available_bytes;
  if (typeof available !== 'number' || !Number.isFinite(available)) return null;
  return { ceilingBytes: storageNodeCapacityCeiling(available, usedBytes), basis: 'available_fraction' };
}

/** OFF is a creation gate only — see flags.storage_nodes_enabled's description. */
function requireStorageNodesEnabled(c: any) {
  if (cfgBool(K.STORAGE_NODES_ENABLED)) return null;
  return c.json({
    error: 'storage nodes are not enabled',
    detail: 'set flags.storage_nodes_enabled to enroll a node; list, drain, disable and delete remain available while it is off',
    code: 'storage_nodes_disabled',
  }, 503);
}

// ── Admin router ─────────────────────────────────────────────────────────

export const storageNodesAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  // Merged view: registered storage_nodes rows PLUS synthesized pending entries
  // from unused, unexpired bootstrap-token rows. One poll endpoint for the whole
  // lifecycle (discovery -> plan -> install -> registered) so the admin panel
  // never has to fan out to a second route to see a box that hasn't registered.
  .get('/storage-nodes', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const now = new Date();
    const [registeredRows, pendingRows] = await Promise.all([
      db.select().from(storageNodes).orderBy(desc(storageNodes.createdAt)),
      db.select().from(storageNodeBootstrapTokens).where(and(
        isNull(storageNodeBootstrapTokens.usedAt),
        gt(storageNodeBootstrapTokens.expiresAt, now),
      )).orderBy(desc(storageNodeBootstrapTokens.createdAt)),
    ]);
    const registered = registeredRows.map((r) => ({ kind: 'registered' as const, ...nodeView(r) }));
    const pending = pendingRows.map((r) => ({
      kind: 'pending' as const,
      token_id: r.id,
      node_id: r.nodeId,
      label: r.label,
      region: r.region,
      endpoint: r.endpoint,
      capacity_bytes: r.capacityBytes,
      weight: r.weight,
      state: pendingEnrollmentState(r),
      plan: r.plan,
      install_stage: r.installStage,
      install_stage_at: r.installStageAt?.toISOString() ?? null,
      inventory: r.inventory,
      // What a directory-mode approval should PREFILL its capacity field with,
      // per reported mount: the most that filesystem can spare under both
      // reserves, which is what an approval of 'max' resolves to. Offered so
      // the default an operator sees is the box's own maximum rather than a
      // round number they had to invent and that strands the difference.
      capacity_proposals: directoryCapacityProposals(r.inventory),
      inventory_source_ip: r.inventorySourceIp,
      inventory_reported_at: r.inventoryReportedAt?.toISOString() ?? null,
      expires_at: r.expiresAt.toISOString(),
      created_at: r.createdAt.toISOString(),
    }));
    return c.json({ nodes: [...registered, ...pending] });
  })

  // Mint an enrollment token.
  //
  // The token plaintext is returned exactly once and never appears in the
  // install command: the command is built HERE, server-side, and returned
  // verbatim so nothing downstream re-derives it — the token travels only on
  // stdin, never a URL, argv or process listing, which is the leak class the
  // host installer's own bootstrap gate exists to avoid.
  .post('/storage-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const off = requireStorageNodesEnabled(c); if (off) return off;
    let body: z.infer<typeof TokenBody>;
    try { body = TokenBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const discovery = body.endpoint === undefined;
    let endpoint: string | null = null;
    if (!discovery) {
      try { endpoint = normalizeStorageEndpoint(body.endpoint!); }
      catch (e: any) { return c.json({ error: e.message }, 400); }
    }

    const nodeId = body.node_id ?? `snode_${ulid()}`;
    const now = new Date();
    const id = `stok_${ulid()}`;
    const plaintext = `stok_${b32(24).toLowerCase()}`;
    const expiresAt = new Date(now.getTime() + body.ttl_seconds * 1000);
    const auth = c.get('auth');
    const tokenHash = await sha256Hex(plaintext);
    const conflict = await db.transaction(async (tx) => {
      // Two CP replicas can receive the same admin request concurrently. Lock
      // both identities before checking so the one-time-token invariant is a
      // database property of this mutation, not a best-effort preflight.
      // Discovery mode has no endpoint yet, so there is nothing to lock or probe
      // on that axis — those steps move to plan approval instead.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`storage-enroll:${nodeId}`}))`);
      if (!discovery) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`storage-endpoint:${endpoint}`}))`);
      }
      const [existingNode] = await tx.select().from(storageNodes).where(eq(storageNodes.id, nodeId)).limit(1);
      if (existingNode && existingNode.state !== 'disabled' && existingNode.state !== 'removed') {
        return `storage node ${nodeId} already exists and must be disabled before re-enrollment`;
      }
      if (!discovery) {
        // Same terminal-state carve-out as the node-id probe above: "disable the
        // node, then enroll a replacement" has to work on the preconfigured path
        // too. Without it a scripted re-enrollment against the same endpoint
        // 409s forever with DELETE as the only escape.
        const [endpointOwner] = await tx.select({ id: storageNodes.id, state: storageNodes.state }).from(storageNodes)
          .where(and(eq(storageNodes.endpoint, endpoint!), ne(storageNodes.id, nodeId))).limit(1);
        if (endpointOwner && endpointOwner.state !== 'disabled' && endpointOwner.state !== 'removed') {
          return `endpoint is already owned by ${endpointOwner.id}`;
        }
      }
      const [pendingNode] = await tx.select({ id: storageNodeBootstrapTokens.id }).from(storageNodeBootstrapTokens)
        .where(and(eq(storageNodeBootstrapTokens.nodeId, nodeId), isNull(storageNodeBootstrapTokens.usedAt),
          gt(storageNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingNode) return `storage node ${nodeId} already has an unused enrollment token`;
      if (!discovery) {
        const [pendingEndpoint] = await tx.select({ id: storageNodeBootstrapTokens.id }).from(storageNodeBootstrapTokens)
          .where(and(eq(storageNodeBootstrapTokens.endpoint, endpoint!), ne(storageNodeBootstrapTokens.nodeId, nodeId),
            isNull(storageNodeBootstrapTokens.usedAt), gt(storageNodeBootstrapTokens.expiresAt, now))).limit(1);
        if (pendingEndpoint) return 'endpoint already has an unused enrollment token';
      }
      await tx.insert(storageNodeBootstrapTokens).values({
        id, tokenHash, nodeId, label: body.label, region: body.region,
        endpoint: discovery ? null : endpoint,
        capacityBytes: discovery ? null : body.capacity_bytes,
        weight: body.weight,
        createdBy: auth.userId ?? 'admin-token', expiresAt,
      });
      return null;
    });
    if (conflict) return c.json({ error: conflict }, 409);
    await audit(c, 'storage_node.bootstrap_token_created', {
      sync: true, resourceType: 'storage_node', resourceId: nodeId,
      metadata: {
        token_id: id, region: body.region, mode: discovery ? 'discovery' : 'preconfigured',
        expires_at: expiresAt.toISOString(),
        ...(discovery ? {} : { endpoint, capacity_bytes: body.capacity_bytes, weight: body.weight }),
      },
    });
    const apiUrl = process.env.PT_PUBLIC_API_URL ?? `https://${c.req.header('host') ?? 'api.platinum.dev'}`;
    // The fleet's listen port, from config rather than a constant — see
    // storage.node_listen_port, which also records why 18048 can never be it.
    // This is a SUGGESTION: the port that actually binds is the one in the
    // endpoint an admin approves, and plan approval enforces the 1024 floor
    // independently of whatever this is set to.
    const listenPort = Math.trunc(cfgNumber(K.STORAGE_NODE_LISTEN_PORT));
    // Temp file, not process substitution: /dev/fd/N from `bash <(curl …)` does
    // not reliably survive `sudo`. The token travels only on stdin — never
    // argv, never an env file, never shell history.
    const installCommand = [
      `curl -fsSLo /tmp/pt-storage-install.sh ${apiUrl}/install-storage-node.sh`,
      `read -rsp 'Paste enrollment token: ' PT_TOK; echo`,
      `printf '%s' "$PT_TOK" | sudo bash /tmp/pt-storage-install.sh \\`,
      `  --control-plane ${apiUrl} --node ${nodeId} --listen-port ${listenPort} --enroll --token-stdin`,
      `unset PT_TOK`,
    ].join('\n');
    return c.json({
      id,
      node_id: nodeId,
      expires_at: expiresAt.toISOString(),
      token_returned_once: plaintext,
      mode: discovery ? 'discovery' as const : 'preconfigured' as const,
      install_command: installCommand,
      // Offered so the admin panel can pre-fill the endpoint it will ask an
      // operator to approve, instead of every panel hardcoding a number.
      suggested_listen_port: listenPort,
      enrollment: {
        method: 'POST',
        path: '/internal/storage-nodes/register',
        transport: 'Authorization: Bearer (installer reads token from stdin or a protected environment file; never URL/argv)',
      },
    }, 201);
  })

  // Bind topology to a token: the ONLY place endpoint, capacity, reserved
  // headroom, zone, failure domain and service kind are set, and an audited
  // admin action — never self-reported by the node at register time. The
  // advisory locks and uniqueness probes live here rather than at mint because
  // topology isn't known until now.
  .post('/storage-nodes/enrollments/:tokenId/plan', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const off = requireStorageNodesEnabled(c); if (off) return off;
    const tokenId = c.req.param('tokenId');
    let body: z.infer<typeof PlanBody>;
    try {
      const raw = await c.req.json();
      const withDefaultKind = (raw && typeof raw === 'object' && !Array.isArray(raw) && !('target_kind' in raw))
        ? { ...raw, target_kind: 'device' }
        : raw;
      body = PlanBody.parse(withDefaultKind);
    } catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let endpoint: string;
    try { endpoint = normalizeStorageEndpoint(body.endpoint); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    const auth = c.get('auth');
    const now = new Date();

    type PlanOutcome =
      | { kind: 'not_found' }
      | { kind: 'used' }
      | { kind: 'expired' }
      | { kind: 'expiring_soon' }
      | { kind: 'already_planned' }
      | { kind: 'no_inventory' }
      | { kind: 'device_not_in_inventory' }
      | { kind: 'device_blocked_in_inventory'; reason: 'is_os_disk' | 'mounted' | 'has_holders' | 'foreign_homehost' | 'has_signature'; device: string }
      | { kind: 'endpoint_not_reported' }
      | { kind: 'endpoint_loopback' }
      | { kind: 'endpoint_not_private' }
      | { kind: 'endpoint_not_tailnet' }
      | { kind: 'endpoint_privileged_port'; port: number }
      | { kind: 'mount_not_reported' }
      | { kind: 'read_only_mount' }
      | { kind: 'capacity_exceeds_available' }
      | { kind: 'capacity_max_unresolvable' }
      | { kind: 'reserved_exceeds_capacity'; capacityBytes: number }
      | { kind: 'data_root_is_mount_point' }
      | { kind: 'conflict'; message: string }
      | { kind: 'ok'; nodeId: string; supersedes: string | null; capacityBytes: number; capacityMode: 'plan' | 'max'; row: typeof storageNodeBootstrapTokens.$inferSelect };

    const outcome: PlanOutcome = await db.transaction(async (tx): Promise<PlanOutcome> => {
      const [tokenRow] = await tx.select().from(storageNodeBootstrapTokens)
        .where(eq(storageNodeBootstrapTokens.id, tokenId)).limit(1);
      if (!tokenRow) return { kind: 'not_found' };
      const nodeId = tokenRow.nodeId;

      // Two locks, fixed order (node then endpoint), so two concurrent
      // approvals of the same node serialize rather than interleave.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`storage-enroll:${nodeId}`}))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`storage-endpoint:${endpoint}`}))`);

      if (tokenRow.usedAt) return { kind: 'used' };
      if (tokenRow.expiresAt.getTime() <= now.getTime()) return { kind: 'expired' };
      if (tokenRow.expiresAt.getTime() - now.getTime() < MIN_PLAN_TTL_MS) return { kind: 'expiring_soon' };
      if (tokenRow.plan) return { kind: 'already_planned' };
      if (!tokenRow.inventory) return { kind: 'no_inventory' };

      // 'max' stops being a sentinel here. Every check below, the stored plan,
      // the audit entry and the box all see one integer — the one this
      // filesystem can spare, computed with the same rule the box will apply
      // again on the hardware.
      const capacityMode = body.capacity_bytes === STORAGE_NODE_CAPACITY_MAX ? 'max' as const : 'plan' as const;
      let capacityBytes: number;
      if (body.capacity_bytes === STORAGE_NODE_CAPACITY_MAX) {
        // The union's refinement already refused 'max' on a device target.
        const resolved = body.target_kind === 'directory'
          ? directoryCapacityMaxBytes(tokenRow.inventory, body.mount)
          : null;
        if (resolved === null) return { kind: 'capacity_max_unresolvable' };
        capacityBytes = resolved;
      } else {
        capacityBytes = body.capacity_bytes;
      }
      // Re-applied against the resolved number: the parse-time copy of this
      // check can only see a capacity that was typed.
      if (body.reserved_bytes >= capacityBytes) return { kind: 'reserved_exceeds_capacity', capacityBytes };

      if (body.target_kind === 'device') {
        const device = inventoryPlanDevice(tokenRow.inventory, body);
        if (!device) return { kind: 'device_not_in_inventory' };
        const blocked = inventoryDeviceBlockedReason(device, body.filesystem_label || DEFAULT_STORAGE_FILESYSTEM_LABEL);
        if (blocked) {
          return {
            kind: 'device_blocked_in_inventory',
            reason: blocked,
            device: String(device?.name ? `/dev/${device.name}` : body.device_by_id),
          };
        }
      }
      if (!endpointReportedByBox(endpoint, tokenRow.inventory, tokenRow.inventorySourceIp)) {
        return { kind: 'endpoint_not_reported' };
      }
      // Ordered AFTER the reported-by-box probe so the more fundamental "you
      // invented this address" answer still wins when both are true.
      const endpointIssue = endpointPlanIssue(endpoint, body.allow_lan_endpoint);
      if (endpointIssue) return { kind: endpointIssue };
      const effectivePort = effectiveEndpointPort(endpoint);
      if (effectivePort < MIN_UNPRIVILEGED_PORT) return { kind: 'endpoint_privileged_port', port: effectivePort };
      if (body.target_kind === 'directory') {
        const issue = directoryPlanIssue({ ...body, capacity_bytes: capacityBytes }, tokenRow.inventory);
        if (issue) return { kind: issue };
      }

      const [existingNode] = await tx.select().from(storageNodes).where(eq(storageNodes.id, nodeId)).limit(1);
      if (existingNode && existingNode.state !== 'disabled' && existingNode.state !== 'removed') {
        return { kind: 'conflict', message: `storage node ${nodeId} already exists and must be disabled before re-enrollment` };
      }
      // A terminal (disabled/removed) owner may be superseded: the documented
      // recovery is "disable the node, then mint a token and enroll a
      // replacement", and a replacement gets a NEW node id — so without this
      // carve-out the retired predecessor keeps owning the endpoint and that
      // path 409s forever, with DELETE as the only escape. Disabled is
      // terminal: PATCH cannot bring a node back, and /disable already revoked
      // every credential it had.
      const [endpointOwner] = await tx.select({ id: storageNodes.id, state: storageNodes.state }).from(storageNodes)
        .where(and(eq(storageNodes.endpoint, endpoint), ne(storageNodes.id, nodeId))).limit(1);
      if (endpointOwner && endpointOwner.state !== 'disabled' && endpointOwner.state !== 'removed') {
        return { kind: 'conflict', message: `endpoint is already owned by ${endpointOwner.id}` };
      }
      // Approval is the admin's audited decision, so it is the moment they are
      // owed the consequence: this endpoint has a terminal owner, and
      // registering the replacement will retire that row.
      const supersedes = endpointOwner?.id ?? null;
      const [pendingNode] = await tx.select({ id: storageNodeBootstrapTokens.id }).from(storageNodeBootstrapTokens)
        .where(and(eq(storageNodeBootstrapTokens.nodeId, nodeId), isNull(storageNodeBootstrapTokens.usedAt),
          gt(storageNodeBootstrapTokens.expiresAt, now), ne(storageNodeBootstrapTokens.id, tokenId))).limit(1);
      if (pendingNode) return { kind: 'conflict', message: `storage node ${nodeId} already has another unused enrollment token` };
      // The terminal-state carve-out above deliberately does NOT extend to this
      // probe: a bootstrap token has no state to be disabled, and the row it
      // matches is an unused, unexpired token whose box may still be mid-install
      // on this very endpoint.
      const [pendingEndpoint] = await tx.select({ id: storageNodeBootstrapTokens.id }).from(storageNodeBootstrapTokens)
        .where(and(eq(storageNodeBootstrapTokens.endpoint, endpoint), ne(storageNodeBootstrapTokens.nodeId, nodeId),
          isNull(storageNodeBootstrapTokens.usedAt), gt(storageNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingEndpoint) return { kind: 'conflict', message: 'endpoint already has an unused enrollment token' };

      const plan = {
        ...(body.target_kind === 'directory'
          ? { target_kind: 'directory' as const, mount: body.mount, data_root: body.data_root }
          : {
              target_kind: 'device' as const,
              device_by_id: body.device_by_id,
              device_serial: body.device_serial,
              device_wwn: body.device_wwn,
              device_size_bytes: body.device_size_bytes,
              device_model: body.device_model,
              ...(body.device_members && body.device_members.length > 0 ? { device_members: body.device_members } : {}),
              ...(body.filesystem_label ? { filesystem_label: body.filesystem_label } : {}),
            }),
        // The placement inputs. They live in the plan rather than on the node
        // row until register because the plan is the single audited artifact
        // the box fetches and acts on — splitting them would mean a box that
        // could see half of what it was approved for.
        service_kind: body.service_kind,
        reserved_bytes: body.reserved_bytes,
        // How the capacity was decided, carried to the box verbatim. 'max'
        // means the number beside it is this control plane's reading of the
        // inventory and the box is to resolve its own from live free space;
        // absent (every plan approved before the sentinel existed) means the
        // number is the plan and the box may only clamp it down.
        ...(capacityMode === 'max' ? { capacity_mode: 'max' as const } : {}),
        ...(body.zone ? { zone: body.zone } : {}),
        ...(body.failure_domain ? { failure_domain: body.failure_domain } : {}),
      };
      // Single-approval guard as a database property, not just the checks
      // above: plan IS NULL AND used_at IS NULL AND expires_at > now() all
      // re-asserted in the WHERE, atomically with the write. The advisory lock
      // already serializes concurrent approvals of the SAME node, so this is
      // defence in depth — the same shape as /register's claim UPDATE.
      const [updated] = await tx.update(storageNodeBootstrapTokens).set({
        endpoint, capacityBytes, weight: body.weight,
        plan, planApprovedAt: now, planApprovedBy: auth.userId ?? 'admin-token',
      }).where(and(
        eq(storageNodeBootstrapTokens.id, tokenId),
        isNull(storageNodeBootstrapTokens.plan),
        isNull(storageNodeBootstrapTokens.usedAt),
        gt(storageNodeBootstrapTokens.expiresAt, now),
      )).returning();
      if (!updated) return { kind: 'already_planned' };
      return { kind: 'ok', nodeId, supersedes, capacityBytes, capacityMode, row: updated };
    });

    switch (outcome.kind) {
      case 'not_found': return c.json({ error: 'enrollment token not found' }, 404);
      case 'used': return c.json({ error: 'enrollment token was already used' }, 409);
      case 'expired': return c.json({ error: 'enrollment token has expired' }, 409);
      case 'expiring_soon': return c.json({ error: 'enrollment token expires too soon to safely prepare a disk — re-mint' }, 400);
      case 'already_planned': return c.json({ error: 'enrollment plan already approved' }, 409);
      case 'no_inventory': return c.json({ error: 'no inventory reported yet — wait for the box to report disks and NICs' }, 400);
      case 'device_not_in_inventory': return c.json({ error: 'the selected device is not present in the reported inventory' }, 400);
      case 'device_blocked_in_inventory': return c.json({
        error: 'the selected device is unusable according to the inventory the box reported',
        detail: {
          is_os_disk: 'it carries the root filesystem, /boot, /boot/efi, or swap',
          mounted: 'it (or a partition on it) is mounted',
          has_holders: 'it has active dm/md holders',
          has_signature: `it already carries a filesystem or partition table — clear it with \`wipefs -a ${outcome.device}\` on the box, then mint a fresh token and re-run the installer`,
          foreign_homehost: `the array is assembled under another host's homehost — re-stamp it with \`mdadm --assemble --update=homehost --homehost=any ${outcome.device}\` on the box, then mint a fresh token and re-run the installer`,
        }[outcome.reason],
        reason: outcome.reason,
      }, 400);
      case 'endpoint_not_reported': return c.json({ error: 'endpoint must match a reported NIC address or the address the inventory was sent from' }, 400);
      case 'endpoint_loopback': return c.json({
        error: 'endpoint must not be a loopback address',
        detail: 'the installer refuses a loopback plan endpoint for a managed enrollment — pick a private-network NIC the region can reach',
      }, 400);
      case 'endpoint_not_private': return c.json({
        error: 'endpoint host must be a private address (10.x, 172.16-31.x, 192.168.x, 100.64/10, or fc00::/7)',
        detail: 'the installer binds this address verbatim and accepts no other class, so a public address is refused on the box after the disk has already been prepared',
      }, 400);
      case 'endpoint_not_tailnet': return c.json({
        error: 'endpoint is outside the tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48) and no other host may be able to reach it',
        detail: 'the endpoint is frozen at approval: the installer bakes it into the node certificate SAN and PATCH refuses to change it, so an unroutable pick costs a full re-enrollment. Pick the tailnet NIC the box reported, or re-send this plan with "allow_lan_endpoint": true if every host that will read from this node shares its LAN.',
      }, 400);
      case 'endpoint_privileged_port': return c.json({
        error: `endpoint port ${outcome.port} is privileged and cannot be bound`,
        detail: 'the storage agent runs as an unprivileged service account with an empty CapabilityBoundingSet, so it cannot bind a port below 1024; an endpoint with no explicit port means 443 — choose an explicit port of 1024 or above',
      }, 400);
      case 'mount_not_reported': return c.json({ error: 'the selected mount is not present in the reported filesystems' }, 400);
      case 'read_only_mount': return c.json({ error: 'the selected filesystem is read-only' }, 400);
      case 'capacity_exceeds_available': return c.json({ error: 'capacity_bytes exceeds 70% of the reported available bytes on that filesystem' }, 400);
      case 'capacity_max_unresolvable': return c.json({
        error: "capacity_bytes 'max' cannot be resolved for that mount",
        detail: 'the mount is absent from the reported filesystems, is read-only, or can spare nothing once the absolute floor and the percentage margin are held back — approve a different mount, or a box with room on it',
      }, 400);
      case 'reserved_exceeds_capacity': return c.json({
        error: 'reserved_bytes must be less than capacity_bytes — a node whose whole budget is headroom can never be placed on',
        capacity_bytes: outcome.capacityBytes,
      }, 400);
      case 'data_root_is_mount_point': return c.json({ error: 'data_root must be a dedicated subdirectory, not a mount point' }, 400);
      case 'conflict': return c.json({ error: outcome.message }, 409);
    }

    await audit(c, 'storage_node.enrollment_plan_approved', {
      sync: true, resourceType: 'storage_node', resourceId: outcome.nodeId,
      metadata: {
        token_id: tokenId, endpoint, capacity_bytes: outcome.capacityBytes,
        capacity_mode: outcome.capacityMode,
        reserved_bytes: body.reserved_bytes, weight: body.weight,
        service_kind: body.service_kind, target_kind: body.target_kind,
        ...(body.allow_lan_endpoint ? { allow_lan_endpoint: true } : {}),
        ...(body.zone ? { zone: body.zone } : {}),
        ...(body.failure_domain ? { failure_domain: body.failure_domain } : {}),
        ...(outcome.supersedes ? { supersedes: outcome.supersedes } : {}),
        ...(body.target_kind === 'directory'
          ? { mount: body.mount, data_root: body.data_root }
          : {
              device_by_id: body.device_by_id,
              device_serial: body.device_serial,
              ...(body.device_members && body.device_members.length > 0 ? { device_members: body.device_members } : {}),
            }),
      },
    });
    return c.json({
      ok: true,
      id: tokenId,
      node_id: outcome.nodeId,
      endpoint,
      // Null on every ordinary approval. Non-null means the endpoint has a
      // terminal owner that registering this node will retire — surfaced so the
      // panel can say so on the approval it just took, rather than the operator
      // discovering the row is gone afterwards.
      supersedes: outcome.supersedes,
      capacity_bytes: outcome.capacityBytes,
      // 'max' when the number above was resolved from the box's own inventory
      // rather than typed by the operator.
      capacity_mode: outcome.capacityMode,
      reserved_bytes: body.reserved_bytes,
      service_kind: body.service_kind,
      weight: body.weight,
      plan: outcome.row.plan,
      plan_approved_at: outcome.row.planApprovedAt!.toISOString(),
    });
  })

  .get('/storage-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select({
      id: storageNodeBootstrapTokens.id,
      nodeId: storageNodeBootstrapTokens.nodeId,
      label: storageNodeBootstrapTokens.label,
      region: storageNodeBootstrapTokens.region,
      endpoint: storageNodeBootstrapTokens.endpoint,
      capacityBytes: storageNodeBootstrapTokens.capacityBytes,
      weight: storageNodeBootstrapTokens.weight,
      createdBy: storageNodeBootstrapTokens.createdBy,
      expiresAt: storageNodeBootstrapTokens.expiresAt,
      usedAt: storageNodeBootstrapTokens.usedAt,
      usedByStorageNodeId: storageNodeBootstrapTokens.usedByStorageNodeId,
      createdAt: storageNodeBootstrapTokens.createdAt,
    }).from(storageNodeBootstrapTokens).orderBy(desc(storageNodeBootstrapTokens.createdAt)).limit(100);
    return c.json(rows.map((r) => ({
      id: r.id, node_id: r.nodeId, label: r.label, region: r.region, endpoint: r.endpoint,
      capacity_bytes: r.capacityBytes, weight: r.weight, created_by: r.createdBy,
      expires_at: r.expiresAt.toISOString(), used_at: r.usedAt?.toISOString() ?? null,
      used_by_storage_node_id: r.usedByStorageNodeId, created_at: r.createdAt.toISOString(),
    })));
  })

  .delete('/storage-nodes/bootstrap-tokens/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [row] = await db.delete(storageNodeBootstrapTokens).where(eq(storageNodeBootstrapTokens.id, id))
      .returning({ id: storageNodeBootstrapTokens.id, nodeId: storageNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'token not found' }, 404);
    await audit(c, 'storage_node.bootstrap_token_deleted', {
      sync: true, resourceType: 'storage_node', resourceId: row.nodeId, metadata: { token_id: id },
    });
    return c.json({ ok: true });
  })

  .patch('/storage-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let rawBody: unknown;
    try { rawBody = await c.req.json(); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: String(e) }, 400); }
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
      const forbidden = Object.keys(rawBody as Record<string, unknown>)
        .filter((field) => STORAGE_NODE_STATIC_PATCH_FIELDS.has(field));
      if (forbidden.length) {
        return c.json({
          error: 'storage node identity is immutable after enrollment',
          detail: 'disable this node, then create a new bootstrap token and re-enroll a replacement to change region, endpoint, capacity, service kind or failure domain',
          forbidden_fields: forbidden,
        }, 400);
      }
    }
    let body: z.infer<typeof PatchBody>;
    try { body = PatchBody.parse(rawBody); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    if (!Object.keys(body).length) return c.json({ error: 'no fields to update' }, 400);
    const id = c.req.param('id');
    const [current] = await db.select().from(storageNodes).where(eq(storageNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'storage node not found' }, 404);
    if (current.state === 'disabled' || current.state === 'removed') {
      return c.json({ error: `a ${current.state} node has revoked credentials; mint a new enrollment token instead` }, 409);
    }
    // The state machine, not an ad-hoc allow-list. PATCH is the one route an
    // operator can reach every settable state through, so it is the one that
    // most needs the grammar applied rather than re-implemented.
    if (body.state !== undefined && !storageNodeCanTransition(current.state, body.state)) {
      return c.json({
        error: `a storage node cannot go from ${current.state} to ${body.state}`,
        current_state: current.state,
      }, 409);
    }
    const updates: Partial<typeof storageNodes.$inferInsert> = { updatedAt: new Date() };
    if (body.label !== undefined) updates.label = body.label;
    if (body.weight !== undefined) updates.weight = body.weight;
    if (body.state !== undefined) updates.state = body.state;
    try {
      const [row] = await db.update(storageNodes).set(updates).where(eq(storageNodes.id, id)).returning();
      await audit(c, 'storage_node.updated', {
        sync: true, resourceType: 'storage_node', resourceId: id,
        metadata: { fields: Object.keys(body), ...(body.state ? { from_state: current.state, to_state: body.state } : {}) },
      });
      return c.json(nodeView(row));
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'endpoint already registered' }, 409);
      throw e;
    }
  })

  // Adjust a node's byte budget without re-enrolling it.
  //
  // Capacity may be RAISED only, and only up to what the node's own telemetry
  // says its filesystem can hold. Lowering is actively dangerous: the
  // storage_nodes_used_within_capacity_ck constraint rejects a capacity below
  // used_bytes, and a node that is suddenly over its budget has no safe move —
  // unlike a cache node it cannot evict its way back under one.
  //
  // reserved_bytes moves in BOTH directions, because it is headroom rather than
  // a claim about the disk: raising it gives back space the node had promised,
  // lowering it takes space the operator had held in reserve. Neither can
  // invalidate data already written.
  // Retire everything a node holds. The bump is issued on the next heartbeat
  // and the agent retires its whole index synchronously on receiving it, so
  // the node is a plain proxy from that moment and refills from the provider.
  //
  // This is the operator control a JuiceFS metadata restore needs: a restore
  // REGRESSES the slice counter, so after one the same object key can hold
  // different bytes and every cached body on every node in that filesystem is
  // potentially a wrong answer. Nothing else invalidates them — the keys the
  // node caches are immutable by construction, which is exactly why the
  // restore is the one event that breaks the assumption.
  //
  // Costs a warm-up and nothing else: a storage node holds no authoritative
  // byte, so there is never a reason to hesitate over this.
  .post('/storage-nodes/:id/cache-generation', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const off = requireStorageNodesEnabled(c); if (off) return off;
    const id = c.req.param('id');
    // Monotonic in the database, not read-then-write: two operators bumping at
    // once must produce two bumps, and a node that saw the intermediate value
    // has already retired its cache for it.
    const [row] = await db.update(storageNodes)
      .set({ cacheGeneration: sql`${storageNodes.cacheGeneration} + 1`, updatedAt: new Date() })
      .where(eq(storageNodes.id, id)).returning();
    if (!row) return c.json({ error: 'storage node not found' }, 404);
    await audit(c, 'storage_node.cache_generation_bumped', {
      sync: true, resourceType: 'storage_node', resourceId: id,
      metadata: { cache_generation: row.cacheGeneration },
    });
    return c.json({
      ok: true,
      node: nodeView(row),
      detail: 'the node retires its whole cache on the heartbeat that carries this generation',
    });
  })

  .post('/storage-nodes/:id/capacity', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let body: z.infer<typeof CapacityBody>;
    try { body = CapacityBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const id = c.req.param('id');
    const [current] = await db.select().from(storageNodes).where(eq(storageNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'storage node not found' }, 404);
    if (current.state === 'disabled' || current.state === 'removed') {
      return c.json({ error: `a ${current.state} node has revoked credentials; mint a new enrollment token instead` }, 409);
    }
    const nextCapacity = body.capacity_bytes ?? Number(current.capacityBytes);
    const nextReserved = body.reserved_bytes ?? Number(current.reservedBytes);
    const metadata = (current.metadata ?? {}) as Record<string, unknown>;

    if (body.capacity_bytes !== undefined) {
      if (body.capacity_bytes <= Number(current.capacityBytes)) {
        return c.json({
          error: 'capacity can be raised but not lowered; lowering would leave a node holding more than its budget with no safe way back — re-enroll to shrink',
          current_capacity_bytes: current.capacityBytes,
        }, 400);
      }
      // Without fresh telemetry there is nothing to validate against, and
      // approving a raise on numbers of unknown age is how a node ends up
      // promising more space than its disk has.
      const heartbeatAgeMs = current.lastHeartbeat ? Math.max(0, Date.now() - current.lastHeartbeat.getTime()) : null;
      const ceiling = heartbeatAgeMs !== null && heartbeatAgeMs <= CAPACITY_TELEMETRY_MAX_AGE_MS
        ? storageNodeRaiseCeiling(metadata, Number(current.usedBytes)) : null;
      if (!ceiling) {
        return c.json({
          error: 'node telemetry is stale; cannot validate the new capacity',
          detail: 'the node must have reported filesystem_available_bytes within the last 120 seconds',
          heartbeat_age_seconds: heartbeatAgeMs === null ? null : Math.round(heartbeatAgeMs / 1000),
        }, 409);
      }
      if (body.capacity_bytes > ceiling.ceilingBytes) {
        return c.json({
          error: ceiling.basis === 'filesystem_size'
            ? 'capacity_bytes exceeds the size of the filesystem this node owns'
            : 'capacity_bytes exceeds 70% of the reported available bytes on that filesystem',
          ceiling_bytes: ceiling.ceilingBytes,
        }, 400);
      }
    }
    if (nextReserved >= nextCapacity) {
      return c.json({
        error: 'reserved_bytes must be less than capacity_bytes — a node whose whole budget is headroom can never be placed on',
        capacity_bytes: nextCapacity,
      }, 400);
    }
    if (nextReserved + Number(current.usedBytes) > nextCapacity) {
      return c.json({
        error: 'reserved_bytes plus what the node already holds exceeds its capacity',
        detail: 'raise capacity first, or reserve less',
        used_bytes: current.usedBytes,
        capacity_bytes: nextCapacity,
      }, 400);
    }
    const [row] = await db.update(storageNodes)
      .set({ capacityBytes: nextCapacity, reservedBytes: nextReserved, updatedAt: new Date() })
      .where(eq(storageNodes.id, id)).returning();
    if (!row) return c.json({ error: 'storage node not found' }, 404);
    await audit(c, 'storage_node.capacity_changed', {
      sync: true, resourceType: 'storage_node', resourceId: id,
      metadata: {
        from_capacity_bytes: current.capacityBytes, to_capacity_bytes: nextCapacity,
        from_reserved_bytes: current.reservedBytes, to_reserved_bytes: nextReserved,
      },
    });
    const view = nodeView(row);
    // An agent that predates capacity adoption never reports node_capacity_bytes,
    // so the row is now ahead of the node. The change is still correct and still
    // audited — it simply takes effect when the agent is updated.
    if (typeof metadata.node_capacity_bytes !== 'number') {
      return c.json({
        ...view,
        note: 'node agent predates dynamic capacity; the change takes effect after the agent is updated',
      });
    }
    return c.json(view);
  })

  // Drain: stop sending new reads here and let placements move elsewhere.
  //
  // THERE IS NOTHING TO FLUSH. A storage node is a read accelerator (ADR-002),
  // so draining is not the "get the data off before it is lost" operation the
  // word usually names — the bytes are already in object storage and the node
  // is only a faster copy of them. Draining takes the node out of topology so
  // no NEW read is routed to it, and leaves it answering the requests already
  // in flight, which is the only thing a hard stop would actually break.
  //
  // So a drain is complete the moment it is recorded. It does not wait for
  // used_bytes to reach zero, there is no "drained" terminal state to wait for,
  // and an operator may disable or delete the node at any point during it
  // without losing anything. The used_bytes in the audit row is what the node
  // will simply drop — it is recorded because "how warm was this box when we
  // pulled it" is a real capacity-planning question, not because anything has
  // to be moved.
  //
  // Reversible by PATCH back to ready, which is the whole difference between
  // this and /disable.
  .post('/storage-nodes/:id/drain', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [current] = await db.select({ state: storageNodes.state }).from(storageNodes)
      .where(eq(storageNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'storage node not found' }, 404);
    if (!storageNodeCanTransition(current.state, 'draining')) {
      return c.json({ error: `a ${current.state} storage node cannot be drained`, current_state: current.state }, 409);
    }
    const [row] = await db.update(storageNodes).set({ state: 'draining', updatedAt: new Date() })
      .where(eq(storageNodes.id, id)).returning();
    if (!row) return c.json({ error: 'storage node not found' }, 404);
    await audit(c, 'storage_node.drained', {
      sync: true, resourceType: 'storage_node', resourceId: id,
      // `dropped_bytes`, not `pending_bytes`: this is warm cache the node will
      // discard, not work owed to anybody.
      metadata: { from_state: current.state, dropped_bytes: row.usedBytes },
    });
    return c.json(nodeView(row));
  })

  // Disable is credential revocation, not only a UI flag. Revocation and the
  // state transition commit atomically; the auth cache is evicted afterwards.
  .post('/storage-nodes/:id/disable', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.update(storageNodes)
        .set({ state: 'disabled', weight: 1, updatedAt: new Date() })
        .where(eq(storageNodes.id, id)).returning({ id: storageNodes.id, usedBytes: storageNodes.usedBytes });
      if (!node) return null;
      const keys = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.storageNodeId, id), isNull(apiKeys.revokedAt),
      )).returning({ prefix: apiKeys.prefix });
      return { usedBytes: node.usedBytes, prefixes: keys.map((k) => k.prefix) };
    });
    if (!outcome) return c.json({ error: 'storage node not found' }, 404);
    for (const prefix of outcome.prefixes) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'storage_node.disabled', {
      sync: true, resourceType: 'storage_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.prefixes.length, dropped_bytes: outcome.usedBytes },
    });
    return c.json({ ok: true, id, state: 'disabled', revoked_api_keys: outcome.prefixes.length });
  })

  // Retirement, and it is UNCONDITIONAL on purpose.
  //
  // Nothing here consults used_bytes, asks whether the node has been drained,
  // or refuses because of what the box is holding — because under ADR-002 there
  // is no answer to "what would we lose". Object storage has every byte the
  // node was serving. A route that could refuse a delete would be the first
  // place the control plane started treating a node as an authority, and would
  // leave an operator unable to retire a box that had already burned down.
  .delete('/storage-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.delete(storageNodes).where(eq(storageNodes.id, id))
        .returning({ id: storageNodes.id, usedBytes: storageNodes.usedBytes });
      if (!node) return null;
      const keys = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
        eq(apiKeys.storageNodeId, id), isNull(apiKeys.revokedAt),
      )).returning({ prefix: apiKeys.prefix });
      await tx.delete(storageNodeBootstrapTokens).where(eq(storageNodeBootstrapTokens.nodeId, id));
      return { usedBytes: node.usedBytes, prefixes: keys.map((k) => k.prefix) };
    });
    if (!outcome) return c.json({ error: 'storage node not found' }, 404);
    for (const prefix of outcome.prefixes) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'storage_node.deleted', {
      sync: true, resourceType: 'storage_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.prefixes.length, dropped_bytes: outcome.usedBytes },
    });
    return c.json({ ok: true, id, revoked_api_keys: outcome.prefixes.length });
  });

// ── Internal (machine) router ────────────────────────────────────────────

// Exported for storageNodeInventoryContract.test.ts, for the same reason
// InventoryBody is: the test parses the body the real installer builds.
export const RegisterBody = z.object({
  agent_version: z.string().trim().min(1).max(120),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: STORAGE_NODE_CAPACITY_SCHEMA,
  // Re-asserted by the box so a mismatch with the approved plan is caught
  // before the node row exists. It is NOT how the value is chosen.
  service_kind: z.string().trim().min(1).max(64),
  service_version: z.string().trim().max(120).optional(),
  storage_kind: z.enum(['hdd', 'sata-ssd', 'nvme', 'network']).optional(),
  filesystem: z.string().trim().max(64).optional(),
  // How this node's storage was prepared, which decides what a later capacity
  // RAISE may be measured against. Optional: an installer that predates the
  // field reports nothing and keeps the conservative 70%-of-free ceiling.
  storage_mode: z.enum(['device', 'directory']).optional(),
  // SHA-256 of the node's self-signed cert's SubjectPublicKeyInfo, hex-encoded.
  // Optional so a pre-TLS agent keeps registering; whatever consumes the pin
  // enforces its presence, because a missing pin must reject an endpoint rather
  // than fall open to unverified TLS. The CP's only job is to store exactly
  // what was reported.
  spki_pin_sha256: z.string().trim().regex(/^[0-9a-f]{64}$/i).optional(),
  // SHA-256 over the DER bytes of the leaf certificate the node is serving on
  // its data endpoint, hex. Recorded so the control plane holds the exact
  // certificate it approved an https endpoint for, and so a later silent swap
  // is visible. Stored in metadata and read by nothing here — the CP never
  // dials a node, so it is evidence, not a check this side performs.
  //
  // Distinct from spki_pin_sha256 on purpose: the SPKI pin survives a
  // certificate renewal that keeps the key, which is what a pinning client
  // wants; this is the certificate itself, which is what an operator comparing
  // against `openssl x509 -fingerprint` on the box has in hand.
  cert_sha256: z.string().trim().regex(/^[0-9a-f]{64}$/i).optional(),
  // Where on the box the bytes actually landed — the mount the plan named, and
  // the data root under it. Accepted rather than dropped because for a
  // directory-mode node this is the ONLY record of it anywhere: the node owns
  // no filesystem, so "delete the node" leaves a directory on somebody else's
  // disk that an operator has to be able to find. Recorded into metadata and
  // read by nothing — the plan, not the box, remains the authority on what was
  // approved. Optional: a device-mode installer that predates the field, and
  // any unmanaged install, reports neither.
  storage_mount: z.string().trim().max(4096).optional(),
  data_root: z.string().trim().max(4096).optional(),
}).strict();

// This renders in a @ts-nocheck admin app — don't trust it to be defensive.
// Strict objects, tight length caps and hard array caps so one malformed
// inventory POST cannot balloon a jsonb column or the admin panel.
const InventoryDeviceSchema = z.object({
  name: z.string().trim().min(1).max(256),
  // Deliberately allowed to be empty. A disk with no /dev/disk/by-id symlink
  // reports '' here, and requiring a value would 400 the WHOLE inventory over
  // one unaddressable device — the box would sit at awaiting_inventory forever
  // with nothing in the panel to explain why. It is reported so the panel can
  // render it blocked; it can never be selected, because a plan's device_by_id
  // must match DEVICE_BY_ID_RE and '' cannot.
  by_id: z.string().trim().max(256),
  serial: z.string().trim().max(256).optional(),
  wwn: z.string().trim().max(256).optional(),
  model: z.string().trim().max(256).optional(),
  size_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES),
  rotational: z.boolean().optional(),
  fstype: z.string().trim().max(256).optional(),
  fs_label: z.string().trim().max(256).optional(),
  partition_table: z.string().trim().max(256).optional(),
  mounted_at: z.string().trim().max(256).optional(),
  holders: z.array(z.string().trim().max(256)).max(64).optional(),
  removable: z.boolean().optional(),
  is_os_disk: z.boolean().optional(),
  kind: z.enum(['disk', 'md']).optional(),
  // True when udev named the array /dev/md/<host>:<name> — the colon form is
  // how mdadm reports that the array's recorded homehost is some other box.
  // Such an array does not auto-assemble after a rename or a reimage. Verified
  // here, never repaired.
  foreign_homehost: z.boolean().optional(),
  members: z.array(z.object({
    name: z.string().trim().max(256),
    parent_disk: z.string().trim().max(256),
    parent_serial: z.string().trim().max(256),
    // For the human approving the erase, not for identity: an admin told only
    // "nvme0n1p2" cannot check that against the disks in front of them.
    parent_model: z.string().trim().max(256).optional(),
    size_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES).optional(),
    id: z.string().trim().max(256).optional(),
  }).strict()).max(64).optional(),
  // Why this is accepted rather than dropped: it is the box's own sentence for
  // why a device cannot be used, and the panel renders it verbatim next to the
  // device. Nothing here is parsed — inventoryDeviceBlockedReason() answers the
  // same question from the STRUCTURED fields above (is_os_disk, mounted_at,
  // holders, foreign_homehost, fstype, fs_label), and that is the answer an
  // approval is refused on. Two independent statements of the same fact is the
  // point: the operator reads one, the guard enforces the other, and a
  // disagreement between them is visible in the panel.
  blocked_reasons: z.array(z.string().trim().max(256)).max(16).optional(),
}).strict();

const InventoryAddressSchema = z.object({
  iface: z.string().trim().min(1).max(256),
  address: z.string().trim().min(1).max(256),
  family: z.enum(['inet', 'inet6']),
  private: z.boolean().optional(),
}).strict();

const InventoryFilesystemSchema = z.object({
  mount: z.string().trim().min(1).max(256),
  // The device backing the mount, as the box's mount table names it. Not used
  // for any decision here — an operator choosing between two same-sized mounts
  // needs to see which one is the array and which one is a single disk, and
  // that fact is free at probe time and unobtainable afterwards.
  source: z.string().trim().max(256).optional(),
  fstype: z.string().trim().max(256),
  size_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES),
  avail_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES),
  // LOAD-BEARING, and the reason this field was added rather than dropped: it
  // is how many bytes the BOX will let a directory-mode node take on this
  // filesystem, after both headroom reserves (see `headroom` below). The
  // approval used to be checked against a second, differently-shaped rule
  // invented on this side — 70% of avail_bytes — which is not the arithmetic
  // the box then runs, so an approval could be refused for being too big while
  // the box would have accepted it, or accepted and then clamped. See
  // directoryPlanIssue(). Optional because an installer that predates it
  // reports nothing, and that case keeps the old rule.
  usable_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES).optional(),
  is_root: z.boolean(),
  read_only: z.boolean(),
}).strict();

/**
 * The headroom rule the box applied when it computed every
 * `filesystems[].usable_bytes`. Reported so an approval can be checked against
 * the box's arithmetic AND the operator can see which arithmetic that was —
 * these two numbers are the control plane's own
 * `limits.storage_node_min_free_gib` / `_pct`, duplicated into the installer
 * because that script is served unauthenticated and cannot read config, so the
 * one thing worth knowing is whether the copy on the box still agrees.
 */
const InventoryHeadroomSchema = z.object({
  min_free_gib: z.number().int().nonnegative().max(1_048_576),
  min_free_pct: z.number().int().min(0).max(100),
}).strict();

// Exported for storageNodeInventoryContract.test.ts, which parses the payload
// the real installer builds with this exact schema object. A second copy of the
// shape in a test would only ever prove the copy right.
export const InventoryBody = z.object({
  agent_version: z.string().trim().min(1).max(120),
  os: z.string().trim().max(256),
  kernel: z.string().trim().max(256),
  ram_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  devices: z.array(InventoryDeviceSchema).max(128),
  addresses: z.array(InventoryAddressSchema).max(32),
  filesystems: z.array(InventoryFilesystemSchema).max(64).optional(),
  // ── Box-asserted context ──────────────────────────────────────────────────
  //
  // Accepted, stored, shown — and trusted for nothing. Every one of these is a
  // string the box chose, so none of them may decide anything: the node id
  // comes from the token, the endpoint comes from an admin's approval, and the
  // one unforgeable fact about where this POST came from is
  // inventory_source_ip, which the route stamps from the TCP peer.
  //
  // They are here instead of dropped because the panel is where an operator
  // decides whether the box in front of them is the box that just enrolled,
  // and "it calls itself midday-hot-storage and intends to listen on
  // 100.110.106.21:18055" is exactly what answers that. `listen` in particular
  // is what the box WILL bind: an endpoint approved that disagrees with it is a
  // node that installs and then cannot be reached.
  node_name: z.string().trim().max(120).optional(),
  hostname: z.string().trim().max(120).optional(),
  listen: z.string().trim().max(120).optional(),
  headroom: InventoryHeadroomSchema.optional(),
}).strict();

const StageBody = z.object({
  stage: z.string().trim().min(1).max(200),
  failed: z.boolean().optional(),
  detail: z.string().trim().max(500).optional(),
}).strict();

// Memoized by (path, mtime) so a busy enrollment window doesn't re-hash a
// multi-MB binary on every poll — only the first request after the binary
// actually changes (a redeploy) pays for the read.
let cachedAgentBinarySha256: { path: string; mtimeMs: number; sha256: string } | null = null;
async function agentBinarySha256(binPath: string, mtimeMs: number): Promise<string> {
  if (cachedAgentBinarySha256 && cachedAgentBinarySha256.path === binPath && cachedAgentBinarySha256.mtimeMs === mtimeMs) {
    return cachedAgentBinarySha256.sha256;
  }
  const buf = await Bun.file(binPath).arrayBuffer();
  const sha256 = createHash('sha256').update(Buffer.from(buf)).digest('hex');
  cachedAgentBinarySha256 = { path: binPath, mtimeMs, sha256 };
  return sha256;
}

// DELIBERATELY NOT .strict(), and every field but one is optional.
//
// A strict heartbeat schema is a deployment ordering trap, and it has already
// been one here: the control plane must be safe to deploy BEFORE the agents
// that talk to it, and agents roll for days afterwards. A strict schema means
// the newer side's extra field 400s against the older side, and a heartbeat
// that 400s is a node that goes dark — which is the same observable as a node
// that died, on every node at once, on the deploy that added the field.
//
// So: an unknown field is ignored, a missing optional field means "this agent
// does not report that", never "the answer is zero/false", and only used_bytes
// is required. The fault fields are read the same way in
// storageNodeBeatIsBad — an absent field is never a fault.
//
// What is NOT here, and must not be added: any notion of un-shipped bytes, a
// ship ledger, a durability watermark, or a write acknowledgement. A storage
// node is a read accelerator (ADR-002); it has no writes owed to anybody, and a
// field implying otherwise would make node loss a data question.
const HeartbeatBody = z.object({
  // The node's cache occupancy — how warm it is, not what it owes. Losing the
  // node loses this number and nothing else.
  used_bytes: z.number().int().nonnegative().max(STORAGE_NODE_MAX_CAPACITY_BYTES),
  object_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  error_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  rejected_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  filesystem_available_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // The SIZE of the filesystem holding the data, not its free space. On a node
  // that owns its whole filesystem this is the real ceiling a raise can be
  // measured against; free space is not, because the node's own bytes are not
  // free and a fraction of a disk it already owns is an arbitrary haircut.
  filesystem_total_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // Inode counters, which bytes say nothing about: a store of small objects
  // exhausts a filesystem's inodes long before its blocks. 0 means the
  // filesystem does not account inodes or could not be read — "unknown", never
  // "none left".
  filesystem_free_inodes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  filesystem_total_inodes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  min_free_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // A node-side refusal to serve that no control-plane directive can lift. The
  // node keeps heartbeating with it set on purpose: refusing AND going quiet is
  // indistinguishable from having died.
  serve_refusal: z.string().max(500).optional(),
  startup_scan_seconds: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  disk_healthy: z.boolean().optional(),
  // The pluggable data service reporting on itself. Absent from an agent that
  // does not run one yet, and an absent field is never a fault.
  service_healthy: z.boolean().optional(),
  service_version: z.string().trim().max(120).optional(),
  last_disk_error: z.string().max(500).optional(),
  // The filesystem a whole-filesystem node re-proves it still owns, sent
  // unconditionally by an agent whose guard is armed — without it, "guard
  // passing" and "guard was never armed" are the same heartbeat.
  storage_guard_mount: z.string().trim().max(4096).optional(),
  storage_guard_error: z.string().max(500).optional(),
  agent_version: z.string().trim().min(1).max(120).optional(),
  // The capacity the node is EFFECTIVELY running at, which is not necessarily
  // the registry row: a change takes effect on the node only once it has been
  // adopted from a heartbeat response. Retained as metadata.node_capacity_bytes
  // so convergence is observable instead of assumed.
  capacity_bytes: STORAGE_NODE_CAPACITY_SCHEMA.optional(),
});

/** The one-time enrollment credential's token id, or null for anything else. */
function enrollmentTokenId(auth: AuthCtx | undefined): string | null {
  if (auth?.role !== 'storage') return null;
  if (!auth.apiKeyId?.startsWith('bootstrap-storage:')) return null;
  if (!auth.storageNodeId) return null;
  return auth.apiKeyId.slice('bootstrap-storage:'.length);
}

export const storageNodesInternalRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/register', async (c) => {
    const auth = c.get('auth');
    const tokenId = enrollmentTokenId(auth);
    if (!tokenId) return c.json({ error: 'one-time storage enrollment credential required' }, 403);
    let body: z.infer<typeof RegisterBody>;
    try { body = RegisterBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let attestedEndpoint: string;
    try { attestedEndpoint = normalizeStorageEndpoint(body.endpoint); }
    catch (e: any) { return c.json({ error: e.message }, 400); }
    // Checked BEFORE the transaction, because /register consumes the one-time
    // token: a box that reaches this point with a prepared disk and then finds
    // the control plane cannot issue it a provider credential must get a
    // retryable error, not a burned token and an unusable node.
    const upstreamCredential = storageNodeUpstreamCredential();
    if (!upstreamCredential) {
      return c.json({
        error: 'the control plane has no object-store credential to issue this node',
        detail: 'set PT_STORAGE_NODE_UPSTREAM_ACCESS_KEY/_SECRET_KEY (a prefix-scoped, delete-less key) or PT_S3_ACCESS_KEY/PT_S3_SECRET_KEY on the control plane, then re-run the installer — the enrollment token is untouched',
      }, 503);
    }

    const nodeKeyId = `key_${ulid()}`;
    const pub = b32(8).toLowerCase();
    const plaintext = `pt_live_${pub}_${b32(32).toLowerCase()}`;
    const prefix = `pt_live_${pub}`;
    // The SigV4 identity a compute host will present TO this node, minted here
    // and returned exactly once. It is NOT the provider credential and must
    // never equal it — the agent refuses to start if the two match, because a
    // caller that can reach the node would then hold the bucket key by reading
    // its own configuration.
    //
    // Shaped like an AWS pair because that is what the agent's SigV4 verifier
    // and every S3 client expect: an uppercase-alphanumeric access key id and
    // a long opaque secret.
    const localCredential = {
      access_key: `PTSTOR${b32(14).toUpperCase()}`,
      secret_key: b32(40).toLowerCase(),
    };
    const orgId = await getAdminOrgId();
    try {
      const outcome = await db.transaction(async (tx) => {
        // Inspect the immutable enrollment claim before consuming it. The
        // subsequent UPDATE repeats the approved predicates, so two CP replicas
        // cannot race a changed plan into the registry.
        const [configured] = await tx.select({
          endpoint: storageNodeBootstrapTokens.endpoint,
          capacityBytes: storageNodeBootstrapTokens.capacityBytes,
          plan: storageNodeBootstrapTokens.plan,
          inventory: storageNodeBootstrapTokens.inventory,
        }).from(storageNodeBootstrapTokens).where(and(
          eq(storageNodeBootstrapTokens.id, tokenId),
          eq(storageNodeBootstrapTokens.nodeId, auth.storageNodeId!),
          isNull(storageNodeBootstrapTokens.usedAt),
          gt(storageNodeBootstrapTokens.expiresAt, new Date()),
        )).limit(1);
        if (!configured) return { kind: 'unavailable' as const };
        // Discovery tokens have no topology until an admin approves a plan.
        // Registering before that is a distinct, clearer failure than the
        // topology-mismatch case below — without this branch it falls into that
        // check and reports `expected_endpoint: null`, which reads like a CP bug
        // rather than "wait for an admin to pick a disk".
        if (configured.endpoint === null || configured.capacityBytes === null || !configured.plan) {
          return { kind: 'plan-not-approved' as const };
        }
        const plan = configured.plan as Record<string, unknown>;
        const approvedServiceKind = String(plan.service_kind ?? '');
        // The approval is a CEILING, not a promise that a filesystem can
        // reproduce an exact raw-device byte count: mkfs necessarily spends a
        // little on metadata and an md device has its own data offset. Demanding
        // exact equality would turn the panel's normal "whole device" default
        // into a token-consuming 409 after the array had already been formatted.
        // The box may report less than the approved ceiling, never more.
        //
        // A max-mode plan is the one case where MORE is the approved outcome:
        // the admin approved "whatever this box can spare", the number stored
        // beside it is only this control plane's reading of an inventory that
        // is minutes old, and free space can legitimately have grown since.
        // The ceiling is then the physical size of the filesystem the plan
        // named — a box may resolve its own capacity, but it cannot invent a
        // disk, and the reserve and the margin are enforced where they are
        // measurable, on the box. Falls back to the stored number when the
        // inventory cannot answer, which never widens the check.
        const capacityCeiling = registerCapacityCeiling(configured.plan, configured.inventory, configured.capacityBytes);
        if (configured.endpoint !== attestedEndpoint || body.capacity_bytes > capacityCeiling) {
          return {
            kind: 'topology-mismatch' as const,
            expectedEndpoint: configured.endpoint,
            // The ceiling that was actually applied, which is the approved
            // number on every plan but a max-mode one.
            expectedCapacityBytes: capacityCeiling,
            expectedServiceKind: approvedServiceKind,
          };
        }
        // The service kind is exact. It is not a measurement — it is which data
        // service the admin approved this box to run, and a box that came up
        // running a different one is not a rounding difference.
        if (approvedServiceKind !== body.service_kind) {
          return {
            kind: 'topology-mismatch' as const,
            expectedEndpoint: configured.endpoint,
            expectedCapacityBytes: configured.capacityBytes,
            expectedServiceKind: approvedServiceKind,
          };
        }
        const [claim] = await tx.update(storageNodeBootstrapTokens).set({
          usedAt: new Date(), usedByStorageNodeId: auth.storageNodeId!,
        }).where(and(
          eq(storageNodeBootstrapTokens.id, tokenId),
          eq(storageNodeBootstrapTokens.nodeId, auth.storageNodeId!),
          eq(storageNodeBootstrapTokens.endpoint, attestedEndpoint),
          eq(storageNodeBootstrapTokens.capacityBytes, configured.capacityBytes),
          isNull(storageNodeBootstrapTokens.usedAt),
          gt(storageNodeBootstrapTokens.expiresAt, new Date()),
        )).returning();
        if (!claim) return { kind: 'unavailable' as const };
        const metadata = {
          ...(body.storage_kind ? { storage_kind: body.storage_kind } : {}),
          ...(body.filesystem ? { filesystem: body.filesystem } : {}),
          ...(body.storage_mode ? { storage_mode: body.storage_mode } : {}),
          ...(body.storage_mount ? { storage_mount: body.storage_mount } : {}),
          ...(body.data_root ? { data_root: body.data_root } : {}),
          ...(body.capacity_bytes !== configured.capacityBytes
            ? { approved_capacity_bytes: configured.capacityBytes }
            : {}),
          // Lowercased so a case-varying agent can't fork the pin into two
          // "different" values across re-registrations of the same node.
          ...(body.spki_pin_sha256 ? { spkiPin: body.spki_pin_sha256.toLowerCase() } : {}),
          ...(body.cert_sha256 ? { certSha256: body.cert_sha256.toLowerCase() } : {}),
          // The identity the node will accept from compute hosts. The SECRET
          // half is returned once below and never stored: this is only the
          // access key id, so an operator can tell which credential a node is
          // enforcing without the control plane holding the means to use it.
          local_access_key_id: localCredential.access_key,
          upstream_credential_scoped: storageNodeUpstreamCredentialIsScoped(),
        };
        // Plan approval deliberately lets a replacement claim a terminal node's
        // endpoint — but endpoint carries a unique index, so the predecessor's
        // row would turn that approval into a 23505 right here, at the END of
        // the install, with the disk already prepared. That is precisely the
        // failure the approval-time probes exist to prevent, so the terminal row
        // goes now. Scoped to a terminal state and a DIFFERENT id: a live owner
        // never reaches this point, and the same-id case is the ordinary
        // re-enrollment the upsert below already handles in place.
        const supersededKeys: string[] = [];
        const [superseded] = await tx.delete(storageNodes).where(and(
          eq(storageNodes.endpoint, attestedEndpoint),
          ne(storageNodes.id, claim.nodeId),
          sql`${storageNodes.state} in ('disabled','removed')`,
        )).returning({ id: storageNodes.id });
        if (superseded) {
          const revoked = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
            eq(apiKeys.storageNodeId, superseded.id), isNull(apiKeys.revokedAt),
          )).returning({ prefix: apiKeys.prefix });
          for (const k of revoked) supersededKeys.push(k.prefix);
        }
        const reservedBytes = Number(plan.reserved_bytes ?? 0);
        const nodeValues = {
          label: claim.label,
          region: claim.region,
          zone: typeof plan.zone === 'string' ? plan.zone : null,
          // claim.endpoint is typed nullable at the table level (discovery
          // tokens start that way), but the UPDATE above only ever matches a row
          // via eq(endpoint, attestedEndpoint) — a string — so any row it
          // returns is structurally guaranteed non-null here.
          endpoint: claim.endpoint!,
          ...storageNodeEnrollmentReadiness(),
          capacityBytes: body.capacity_bytes,
          // Clamped to what the box actually reported: a reservation approved
          // against the plan's ceiling can exceed a capacity the box came back
          // smaller with, and the CHECK would then reject the whole register
          // after the disk was prepared.
          reservedBytes: Math.min(reservedBytes, Math.max(0, body.capacity_bytes - 1)),
          usedBytes: 0,
          weight: claim.weight,
          serviceKind: approvedServiceKind,
          serviceVersion: body.service_version ?? null,
          failureDomain: typeof plan.failure_domain === 'string' ? plan.failure_domain : null,
          agentVersion: body.agent_version,
          metadata,
        };
        const [node] = await tx.insert(storageNodes).values({ id: claim.nodeId, ...nodeValues })
          .onConflictDoUpdate({
            target: storageNodes.id,
            set: { ...nodeValues, updatedAt: new Date() },
          }).returning();
        await tx.insert(apiKeys).values({
          id: nodeKeyId, orgId, userId: null, prefix, hash: await sha256Hex(plaintext),
          scopes: ['storage:*'], name: `storage:${claim.nodeId}`, storageNodeId: claim.nodeId,
        });
        return { kind: 'registered' as const, node, supersededNodeId: superseded?.id ?? null, supersededKeys };
      });
      if (outcome.kind === 'unavailable') return c.json({ error: 'enrollment token was already used or expired' }, 409);
      if (outcome.kind === 'plan-not-approved') {
        return c.json({
          error: 'enrollment plan not yet approved',
          detail: 'an admin must choose a disk, an endpoint and a service kind for this token in the admin panel before the box can register',
        }, 409);
      }
      if (outcome.kind === 'topology-mismatch') {
        return c.json({
          error: 'storage node topology does not match enrollment token',
          detail: 'the listener endpoint and service kind must match the approved plan and reported capacity cannot exceed its approved ceiling; mint a replacement token if the intended topology changed',
          expected_endpoint: outcome.expectedEndpoint,
          expected_capacity_bytes: outcome.expectedCapacityBytes,
          expected_service_kind: outcome.expectedServiceKind,
        }, 409);
      }
      const registered = outcome.node;
      // Same post-commit eviction the disable/delete routes do: the auth cache
      // is keyed by prefix and would otherwise keep answering for a credential
      // this transaction just revoked.
      for (const prefix of outcome.supersededKeys) evict(authCacheKey.apiKey(prefix));
      // The topology cache is keyed by region and holds a five-second snapshot
      // that does not know this node exists. Dropping it here costs one query
      // and removes the window in which a freshly-enrolled node is invisible.
      invalidateStorageTopology();
      await audit(c, 'storage_node.registered', {
        sync: true, resourceType: 'storage_node', resourceId: registered.id,
        metadata: {
          region: registered.region, endpoint: registered.endpoint,
          capacity_bytes: registered.capacityBytes, reserved_bytes: registered.reservedBytes,
          service_kind: registered.serviceKind, failure_domain: registered.failureDomain,
          ...(outcome.supersededNodeId ? { supersedes: outcome.supersededNodeId } : {}),
        },
      });
      // A SECOND event, filed under the retired node's OWN id. The row is gone,
      // so this is the last thing that will ever mention it: without it,
      // querying the superseded id shows storage_node.disabled and then silence,
      // and nothing in the log explains where the record went. An audit trail
      // has to answer the question from either end.
      if (outcome.supersededNodeId) {
        await audit(c, 'storage_node.superseded', {
          sync: true, resourceType: 'storage_node', resourceId: outcome.supersededNodeId,
          metadata: {
            endpoint: registered.endpoint,
            superseded_by: registered.id,
            revoked_api_keys: outcome.supersededKeys.length,
          },
        });
      }
      // ── The one-time credential handoff ──────────────────────────────────
      //
      // WHICH SIDE MOVED, AND WHY: the control plane did. The installer's
      // vocabulary (node_id / node_api_key / upstream_credentials /
      // local_credentials) is what install_credentials_from_register reads,
      // and that script is served byte-verbatim and unauthenticated to boxes
      // that fetch it fresh on every enrollment — but a box that fetched it
      // yesterday is running yesterday's copy, and a control plane can add a
      // field compatibly where a deployed script cannot be recalled. The
      // installer's names are also the better ones: `node_api_key` says what
      // the value is, and there was no name at all for the other two because
      // the CP never issued them.
      //
      // control_plane_api_key_returned_once is kept as an alias for the same
      // value. It is the cache fleet's word for it and it is what the existing
      // enrollment tests read; dropping it would break a contract to rename a
      // field, which is not a trade worth making.
      //
      // upstream_credentials appears HERE and nowhere else: never in the plan
      // (polled repeatedly by a bearer on an unattended box), never in the
      // installer (published unauthenticated), never in argv. The installer
      // writes it to a 0600 file owned by the service account.
      return c.json({
        node: nodeView(registered),
        node_id: registered.id,
        node_api_key: plaintext,
        control_plane_api_key_returned_once: plaintext,
        credential_use: 'CP registration and heartbeat only; never expose this key on the storage data endpoint or copy it to compute hosts',
        upstream_credentials: upstreamCredential,
        local_credentials: localCredential,
      }, 201);
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'storage endpoint or node credential already registered' }, 409);
      throw e;
    }
  })

  // Disk/NIC inventory the installer probes read-only right after the token is
  // pasted. Authenticated by the SAME stok used for /register — it does NOT
  // consume the token, so the box can re-post (retry, or re-probe after
  // swapping a disk) any number of times before an admin approves a plan.
  .post('/enrollment/inventory', async (c) => {
    const auth = c.get('auth');
    const tokenId = enrollmentTokenId(auth);
    if (!tokenId) return c.json({ error: 'one-time storage enrollment credential required' }, 403);
    let body: z.infer<typeof InventoryBody>;
    try { body = InventoryBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    // Unspoofable TCP peer, stamped at the request entry. The admin panel shows
    // this next to the reported NICs; a forged inventory body is an
    // admin-steering channel and this is the one part of it the box cannot lie
    // about.
    const sourceIp = clientIpFromHeaders(c.req.raw.headers);
    const now = new Date();
    const [row] = await db.update(storageNodeBootstrapTokens).set({
      inventory: body,
      inventoryReportedAt: now,
      inventorySourceIp: sourceIp,
      // A re-post voids any plan an admin already approved: the plan is pinned
      // to a fingerprint taken from the PREVIOUS inventory, and applying it
      // against different hardware is exactly the class of bug the disk guards
      // exist to make impossible. Forcing a fresh approval is cheap; a silently
      // stale plan is not.
      plan: null, planApprovedAt: null, planApprovedBy: null,
      // Everything describing the PREVIOUS attempt's progress is stale for the
      // same reason. Leaving them is not cosmetic: pendingEnrollmentState lets
      // installFailed win over every other stage, so one reported failure would
      // pin the panel at `failed` forever while the box polls happily for a disk.
      installStage: null, installStageAt: null, installFailed: false,
    }).where(and(
      eq(storageNodeBootstrapTokens.id, tokenId),
      eq(storageNodeBootstrapTokens.nodeId, auth.storageNodeId!),
      isNull(storageNodeBootstrapTokens.usedAt),
      gt(storageNodeBootstrapTokens.expiresAt, now),
    )).returning({ nodeId: storageNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    await audit(c, 'storage_node.enrollment_inventory_reported', {
      sync: true, resourceType: 'storage_node', resourceId: row.nodeId,
      metadata: {
        token_id: tokenId, device_count: body.devices.length,
        address_count: body.addresses.length, source_ip: sourceIp,
      },
    });
    return c.json({ ok: true });
  })

  // Polled by the box's oneshot while it waits for an admin to pick a disk.
  // NEVER any secret in this response: it is reachable, repeatedly, by a bearer
  // that lives on disk on an unattended box before that box has even finished
  // being provisioned.
  .get('/enrollment/plan', async (c) => {
    const auth = c.get('auth');
    const tokenId = enrollmentTokenId(auth);
    if (!tokenId) return c.json({ error: 'one-time storage enrollment credential required' }, 403);
    const [row] = await db.select({
      nodeId: storageNodeBootstrapTokens.nodeId,
      region: storageNodeBootstrapTokens.region,
      endpoint: storageNodeBootstrapTokens.endpoint,
      capacityBytes: storageNodeBootstrapTokens.capacityBytes,
      plan: storageNodeBootstrapTokens.plan,
      expiresAt: storageNodeBootstrapTokens.expiresAt,
      usedAt: storageNodeBootstrapTokens.usedAt,
    }).from(storageNodeBootstrapTokens).where(and(
      eq(storageNodeBootstrapTokens.id, tokenId),
      eq(storageNodeBootstrapTokens.nodeId, auth.storageNodeId!),
    )).limit(1);
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
      return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    }
    if (!row.plan || row.endpoint === null || row.capacityBytes === null) {
      return c.json({ status: 'awaiting_plan' as const });
    }
    // The three things the box needs that are not an admin decision: where to
    // get the agent, what it must hash to, and which bucket to read through.
    // None of them is a secret, which is the rule this route is held to.
    const binary = await agentBinaryHandoff(c);
    const upstream = storageNodeUpstreamCoordinates();
    return c.json({
      status: 'approved' as const,
      // The audited artifact, verbatim and unrenamed.
      plan: row.plan,
      endpoint: row.endpoint,
      capacity_bytes: row.capacityBytes,
      node_id: row.nodeId,
      region: row.region,
      expires_at: row.expiresAt.toISOString(),
      // The same plan in the vocabulary the on-box gate reads.
      ...planFieldsForBox(row.plan as Record<string, unknown>, row.endpoint),
      ...(binary ?? {}),
      ...(upstream ? {
        upstream_endpoint: upstream.endpoint,
        upstream_region: upstream.region,
        upstream_bucket: upstream.bucket,
        ...(upstream.prefix ? { upstream_prefix: upstream.prefix } : {}),
      } : {}),
      // Named rather than left to a missing field, so the box can say WHY it
      // refused a plan it otherwise understood. Both of these are control-plane
      // configuration problems, not anything an operator can fix on the node.
      ...(binary ? {} : { binary_unavailable: 'dist/storage-agent is missing on the control plane' }),
      ...(upstream ? {} : { upstream_unavailable: 'no upstream object store is configured on the control plane: set PT_STORAGE_NODE_UPSTREAM_ENDPOINT/_REGION/_BUCKET (and _PREFIX), or configure the JuiceFS object store this node is meant to front' }),
    });
  })

  // High-frequency machine channel — see the EXEMPT entry in
  // audit-coverage.test.ts, same reasoning as the heartbeat exemption.
  .post('/enrollment/stage', async (c) => {
    const auth = c.get('auth');
    const tokenId = enrollmentTokenId(auth);
    if (!tokenId) return c.json({ error: 'one-time storage enrollment credential required' }, 403);
    let body: z.infer<typeof StageBody>;
    try { body = StageBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const [row] = await db.update(storageNodeBootstrapTokens).set({
      installStage: body.detail ? `${body.stage}: ${body.detail}` : body.stage,
      installStageAt: new Date(),
      ...(body.failed ? { installFailed: true } : {}),
    }).where(and(
      eq(storageNodeBootstrapTokens.id, tokenId),
      eq(storageNodeBootstrapTokens.nodeId, auth.storageNodeId!),
      isNull(storageNodeBootstrapTokens.usedAt),
    )).returning({ nodeId: storageNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    return c.json({ ok: true });
  })

  // The pre-built storage-agent binary, stok-gated so it is never a public
  // download. 503s when dist/storage-agent is missing — which is also the state
  // this subsystem ships in, before the data service that runs on a node has
  // been chosen. That is deliberate: the enrollment layer is complete and
  // usable without it, and the box is told plainly what is not ready rather
  // than downloading something that does not exist.
  .get('/enrollment/agent-binary', async (c) => {
    const auth = c.get('auth');
    const tokenId = enrollmentTokenId(auth);
    if (!tokenId) return c.json({ error: 'one-time storage enrollment credential required' }, 403);
    const binPath = storageAgentBinaryPath();
    const file = Bun.file(binPath);
    if (!(await file.exists())) {
      return c.json({ error: 'storage-agent binary not ready: dist/storage-agent missing on CP' }, 503);
    }
    const sha256 = await agentBinarySha256(binPath, file.lastModified);
    return new Response(file, {
      headers: {
        'content-type': 'application/octet-stream',
        'x-platinum-agent-sha256': sha256,
      },
    });
  })

  // The heartbeat is the control channel. The node reports what it holds and
  // what is wrong with it; the response carries the budget it should be running
  // at, whether it may serve, and any drain directive. That is the ONLY way a
  // running node learns its capacity changed or that it is being drained —
  // there is no push channel and there should not be one.
  .post('/:id/heartbeat', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    // A one-time enrollment credential must NOT be able to heartbeat: it is a
    // bearer that lives on disk on an unattended box before the node exists, and
    // the node key that replaces it is the thing bound to this id.
    if (auth?.role !== 'storage' || !auth.storageNodeId || auth.storageNodeId !== id
      || auth.apiKeyId?.startsWith('bootstrap-storage:')) {
      return c.json({ error: 'storage credential not authorized for this node' }, 403);
    }
    let body: z.infer<typeof HeartbeatBody>;
    try { body = HeartbeatBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const [current] = await db.select({
      state: storageNodes.state,
      capacityBytes: storageNodes.capacityBytes,
      reservedBytes: storageNodes.reservedBytes,
      metadata: storageNodes.metadata,
    }).from(storageNodes).where(eq(storageNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'storage node is not registered' }, 404);
    if (body.used_bytes > Number(current.capacityBytes)) {
      return c.json({ error: 'used_bytes cannot exceed the node capacity_bytes' }, 400);
    }
    const depool = storageNodeDepoolDecision(
      (current.metadata ?? {}) as Record<string, unknown>,
      {
        diskHealthy: body.disk_healthy,
        serviceHealthy: body.service_healthy,
        storageGuardError: body.storage_guard_error,
        serveRefusal: body.serve_refusal,
      },
    );
    const metadata = {
      ...(body.object_count !== undefined ? { object_count: body.object_count } : {}),
      ...(body.error_count !== undefined ? { error_count: body.error_count } : {}),
      ...(body.rejected_count !== undefined ? { rejected_count: body.rejected_count } : {}),
      ...(body.filesystem_available_bytes !== undefined ? { filesystem_available_bytes: body.filesystem_available_bytes } : {}),
      ...(body.filesystem_total_bytes !== undefined ? { filesystem_total_bytes: body.filesystem_total_bytes } : {}),
      ...(body.filesystem_free_inodes !== undefined ? { filesystem_free_inodes: body.filesystem_free_inodes } : {}),
      ...(body.filesystem_total_inodes !== undefined ? { filesystem_total_inodes: body.filesystem_total_inodes } : {}),
      ...(body.min_free_bytes !== undefined ? { min_free_bytes: body.min_free_bytes } : {}),
      ...(body.startup_scan_seconds !== undefined ? { startup_scan_seconds: body.startup_scan_seconds } : {}),
      ...(body.disk_healthy !== undefined ? { disk_healthy: body.disk_healthy } : {}),
      ...(body.service_healthy !== undefined ? { service_healthy: body.service_healthy } : {}),
      ...(body.last_disk_error !== undefined ? { last_disk_error: body.last_disk_error } : {}),
      ...(body.capacity_bytes !== undefined ? { node_capacity_bytes: body.capacity_bytes } : {}),
      // The depool decision, folded in on the beat that produced it so the
      // counters and the flag can never disagree with the fault fields beside
      // them.
      ...depool,
      // Cleared explicitly when the node stops reporting them: metadata is
      // merged with `||`, so an omitted key would leave a stale reason — or a
      // stale armed-ness — on the row long after the fault cleared.
      serve_refusal: body.serve_refusal ?? null,
      storage_guard_mount: body.storage_guard_mount ?? null,
      storage_guard_error: body.storage_guard_error ?? null,
    };
    // A heartbeat may move a node only along the two edges the machine itself
    // owns (join -> serving, and in/out of degraded). Draining, offline,
    // disabled and removed are operator decisions and a beat that overwrote one
    // would silently cancel it — a node mid-drain beats exactly as often as any
    // other.
    const nextState = storageNodeStateAfterBeat(current.state, depool.topology_depooled);
    const [row] = await db.update(storageNodes).set({
      usedBytes: body.used_bytes,
      lastHeartbeat: new Date(),
      ...(nextState ? { state: nextState } : {}),
      ...(body.agent_version ? { agentVersion: body.agent_version } : {}),
      ...(body.service_version ? { serviceVersion: body.service_version } : {}),
      metadata: sql`${storageNodes.metadata} || ${JSON.stringify(metadata)}::jsonb`,
      updatedAt: new Date(),
    }).where(eq(storageNodes.id, id)).returning();
    if (!row) return c.json({ error: 'storage node is not registered' }, 404);
    return c.json({
      ok: true,
      node: nodeView(row),
      serve_data: storageNodeShouldServeData(row.state) && !depool.topology_depooled,
      // The directive. `drain` means "you are out of topology, no new read will
      // be routed to you, and you may be retired at any moment" — it is NOT an
      // instruction to flush anything, because there is nothing to flush. An
      // agent's correct response is to keep answering what it already has and
      // to stop admitting new entries.
      drain: row.state === 'draining',
      state: row.state,
      // The node's budget propagation channel. An agent that predates it ignores
      // these; a new agent adopts them under a clamp to its own physical disk.
      capacity_bytes: row.capacityBytes,
      reserved_bytes: row.reservedBytes,
      // The generation this node is vouched for. The agent serves NOTHING from
      // cache while it is unknown, so a response that omits it turns every
      // node into a plain proxy — which is what happened for as long as this
      // field did not exist. Any change to it retires that node's whole cache,
      // which is the mechanism that makes a JuiceFS metadata restore safe.
      cache_generation: row.cacheGeneration,
      ...(depool.topology_depooled ? { depool_reason: depool.depool_reason } : {}),
    });
  });
