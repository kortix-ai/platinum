// Regional L2 CAS cache-node registry and machine enrollment.
//
// Security boundaries:
//   - cache nodes are NOT compute hosts and can never be scheduler candidates;
//   - ctok_ enrollment credentials are single-use and stored only as SHA-256;
//   - the returned pt_live_ credential is node-scoped and is accepted only by
//     cacheConfinement's register/heartbeat allow-list;
//   - that node credential is NOT the data-plane bearer used by compute hosts;
//   - no S3 credential, installer command containing a secret, or query-string
//     secret is produced by these routes.

import { publicApiUrlForHost } from '../publicUrl';
import { Hono } from 'hono';
import { cacheNodeRollRoutes } from './cacheNodeRoll';
import { z } from 'zod';
import { ulid } from 'ulid';
import { isIP } from 'node:net';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { and, desc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { inGlobalHalf, type DbTx } from '../db/global';
import { apiKeys, cacheNodeBootstrapTokens, cacheNodes } from '../db/schema';
import { b32, sha256Hex } from '../crypto';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { audit } from '../audit';
import { authCacheKey, evict } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';
import { clientIp, isInternalIp, isLoopbackIp } from '../rateLimit';
import { CACHE_GRANT_PURPOSE, cacheGrantPublicKeys } from '../cacheGrant';
import { cacheNodeDepoolDecision, regionalCacheConfigForHost } from '../cacheTopology';
import { livesetKey, storedLivesetHeader } from '../cacheLiveset';
import { makeClient, s3Cfg } from '../s3';
import { CACHE_NODE_STALE_AFTER_MS } from '../cacheNodeStaleWatch';
import { CAS_TIER_WINDOWS, readCasTierStats, type CasTierWindow } from '../hostCasTierStats';
import { ingestCacheNodeInsight, readCacheNodeInsight } from '../cacheNodeInsight';

const TOKEN_TTL_S = 24 * 60 * 60;
const TOKEN_MAX_TTL_S = 7 * 24 * 60 * 60;
// One explicit product ceiling shared with cache-agent's
// regionalcache.MaxSupportedCapacityBytes and the installer. This admits the
// current 7.68 TB class while rejecting impossible enrollment claims before a
// one-time token can be minted or consumed.
export const CACHE_NODE_MAX_CAPACITY_BYTES = 32_000_000_000_000;
export const CACHE_NODE_CAPACITY_SCHEMA = z.number().int().positive().max(CACHE_NODE_MAX_CAPACITY_BYTES);

// A plan-approval taken against a token that is about to expire strands a
// half-formatted disk: the box re-verifies the fingerprint and mkfs's, which
// can take longer than a token's last few minutes, and a dead credential
// mid-format is worse than refusing the approval up front and asking for a
// re-mint.
const MIN_PLAN_TTL_MS = 15 * 60 * 1000;

// The only shape a plan may address a disk by. `/dev/sdX` and `/dev/nvmeXnY`
// are not stable across reboots (see the contract's disk-preparation
// guards) — a plan naming one of those would silently point at a different
// physical disk after the box's next boot.
const DEVICE_BY_ID_RE = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:+-]+$/;
// An md array is addressed by the UUID of the array itself. `md-name-*` links
// exist too and are deliberately not accepted: they carry the hostname, so a
// rename re-points them. Nothing else about by-id changes — md0/md127
// renumbering across boots is exactly what by-id is for.
const MD_BY_ID_PREFIX = '/dev/disk/by-id/md-';

export function isMdDeviceByIdPath(byId: string): boolean {
  return byId.startsWith(MD_BY_ID_PREFIX);
}

/**
 * What an array's members ARE, as one canonical string: sorted, de-duped, and
 * joined. The control plane derives it from the inventory the box reported and
 * the box re-derives it from live sysfs, so the two are compared verbatim
 * rather than by a set-equality rule each side implements slightly
 * differently.
 *
 * The box picks each member's id: the physical disk's serial where there is
 * one — that is what pins an array to hardware — and the member's kernel name
 * where there is not, which is the case for a member that is a whole device
 * rather than a partition, and for every loop device. `id` is read straight
 * through; parent_serial/name are the fallback for an installer that predates
 * the field.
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
// What the box labels a cache filesystem when a plan does not name one. Must
// stay equal to ENROLL_DEFAULT_FS_LABEL in install-cache-node.sh: it is how
// both sides recognise a filesystem an earlier apply of ours left behind.
export const DEFAULT_CACHE_FILESYSTEM_LABEL = 'ptcache';

// Directory-mode plans (the "use existing storage" path — see the onboarding
// contract's addendum) address a subdirectory of an already-mounted
// filesystem instead of a disk. `mount`/`data_root` both get written into
// shell (`install -d`, a systemd drop-in) on the box, so the same
// no-surprises charset discipline as DEVICE_BY_ID_RE/FILESYSTEM_LABEL_RE
// applies: absolute, no whitespace. `..` is checked separately because a
// single regex for "absolute, no whitespace, no .. segment" is unreadable.
const ABSOLUTE_PATH_RE = /^\/[^\s]*$/;

function hasParentTraversal(p: string): boolean {
  return p.split('/').some((seg) => seg === '..');
}

// "Under the chosen mount" per the addendum. Root ('/') is deliberately
// permissive here — every absolute path is "under" it — because the
// meaningful refusal for root-adjacent paths is the exact-match blocklist
// below, not prefix matching.
function dataRootUnderMount(dataRoot: string, mount: string): boolean {
  const prefix = mount === '/' ? '/' : `${mount}/`;
  return dataRoot === mount || dataRoot.startsWith(prefix);
}

// A directory plan must be a DEDICATED subdirectory, never a mount point
// itself: pointing the cache root at a mount masks whatever else lands there
// and makes "is this disposable" ambiguous. Checked against both a static
// list of paths load-bearing for the box's own OS (independent of what the
// box happens to report) and, at approval time, every mount the box actually
// reported (see directoryPlanIssue below).
const DATA_ROOT_FORBIDDEN_EXACT = new Set([
  '/', '/boot', '/etc', '/home', '/var', '/usr', '/opt', '/mnt', '/dev', '/proc', '/sys', '/run', '/var/platinum',
]);

/**
 * Where the CP expects the pre-built cache-agent binary — the same layout
 * `/install/source.tar.gz` uses for host-agent/invm-agent: dropped at
 * `<repo root>/dist/` by deploy-bundle.sh, two levels above `apps/api`
 * (this process's cwd per the systemd unit).
 *
 * PT_CACHE_AGENT_BINARY overrides it. The integration suites stub the binary,
 * and three of them sharing one repo-wide path raced when run side by side:
 * one removed its stub while another was minting (503 "binary not ready").
 */
export function cacheAgentBinaryPath(): string {
  const override = process.env.PT_CACHE_AGENT_BINARY?.trim();
  if (override) return override;
  const repoRoot = path.resolve(process.cwd(), '..', '..');
  return path.join(repoRoot, 'dist', 'cache-agent');
}

/** Discovery-mode enrollment states, derived — never stored directly. */
export type PendingEnrollmentState = 'awaiting_inventory' | 'awaiting_plan' | 'installing' | 'failed';

export function pendingEnrollmentState(row: {
  inventory: unknown;
  plan: unknown;
  installFailed: boolean;
}): PendingEnrollmentState {
  // installFailed wins regardless of stage: a box can fail after a plan was
  // approved (mkfs refused a non-blank disk, TLS generation errored, …), and
  // the admin panel needs that surfaced over "installing" forever.
  if (row.installFailed) return 'failed';
  if (!row.inventory) return 'awaiting_inventory';
  if (!row.plan) return 'awaiting_plan';
  return 'installing';
}

/**
 * A plan's device fingerprint must be a device the box actually reported —
 * never anything the admin panel typed free-hand. Matches on ALL FOUR
 * identity fields (by-id, serial, wwn, size, model): a by-id match alone
 * would let a stale plan survive a disk swap that kept the same slot path.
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
    // For a whole disk both sides are '' and this is a no-op. For an md target
    // it is the identity that matters most: the array UUID says WHICH array,
    // and this says what it is actually made of, so a member swapped between
    // inventory and approval is a miss.
    deviceMemberIds(d?.members) === planMembers) ?? null;
}

/**
 * Why a device the box reported can never be formatted, from the box's own
 * inventory.
 *
 * The box's phase-2 guards (assert_not_os_disk, assert_not_mounted,
 * assert_no_holders) remain the authority and are unconditional — this is
 * defence in depth for the fact that until now ONLY the browser refused these.
 * The admin panel greys such a disk out, but the panel is not a security
 * boundary: a hand-rolled POST naming the OS disk was approved, audited as an
 * approved plan, and only caught once the box had already fetched it. An
 * operator then has a failed install and a consumed token to unpick, for a
 * decision that was answerable at approval time from data already in hand.
 */
export function inventoryDeviceBlockedReason(
  device: any,
  expectedFilesystemLabel: string = DEFAULT_CACHE_FILESYSTEM_LABEL,
): 'is_os_disk' | 'mounted' | 'has_holders' | 'foreign_homehost' | 'has_signature' | null {
  if (device?.is_os_disk === true) return 'is_os_disk';
  if (typeof device?.mounted_at === 'string' && device.mounted_at.trim() !== '') return 'mounted';
  if (Array.isArray(device?.holders) && device.holders.length > 0) return 'has_holders';
  if (device?.foreign_homehost === true) return 'foreign_homehost';
  if (deviceCarriesForeignSignature(device, expectedFilesystemLabel)) return 'has_signature';
  return null;
}

/**
 * A filesystem or partition table already on the device, that is not one of
 * ours.
 *
 * The box refuses such a device in phase 2 — unconditionally, and AFTER the
 * one-time token has been consumed and the plan fetched. The documented escape
 * (`--allow-wipe-signatures`) additionally demands a serial typed at an
 * interactive terminal, which the systemd oneshot that actually runs phase 2
 * does not have and can never have. So the operator's whole outcome is a burned
 * token, a node stuck at `installing`, and a re-mint — for a fact the control
 * plane was holding in the inventory the entire time.
 *
 * The carve-out mirrors the box's own is_our_own_prior_format exactly: an ext4
 * filesystem carrying the label this plan would use is a crashed apply of ours,
 * which phase 2 re-adopts without reformatting. Refusing that at approval would
 * make the control plane reject a device the box would have accepted, which is
 * a worse bug than the one being fixed.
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
 * Directory-mode approval-time checks that need the box's reported inventory
 * (the structural checks — absolute path, no `..`, under the chosen mount —
 * already ran in PlanBody's superRefine and don't need this). Mirrors the
 * installer's local `validate_data_root` --allow-shared-filesystem check
 * (70% of available bytes), so the two sides compute the same rule from the
 * same facts.
 *
 * That mirroring is not a guarantee the box will accept whatever the panel
 * approves, and testing proved the older claim to that effect false. The box
 * re-reads live free space, and on a shared filesystem a third party can
 * legitimately consume some between the inventory and the apply; the numbers
 * here are as old as the inventory. What the mirroring buys is that an
 * approval at the stated ceiling is not stranded by arithmetic alone.
 */
function directoryPlanIssue(
  body: { mount: string; data_root: string; capacity_bytes: number },
  inventory: unknown,
): 'mount_not_reported' | 'read_only_mount' | 'capacity_exceeds_available' | 'data_root_is_mount_point' | null {
  const filesystems = (inventory as any)?.filesystems;
  const list = Array.isArray(filesystems) ? filesystems : [];
  const fs = list.find((f: any) => f?.mount === body.mount);
  if (!fs) return 'mount_not_reported';
  if (fs.read_only) return 'read_only_mount';
  if (body.capacity_bytes > Math.floor(fs.avail_bytes * 0.7)) return 'capacity_exceeds_available';
  const isMountPoint = DATA_ROOT_FORBIDDEN_EXACT.has(body.data_root) || list.some((f: any) => f?.mount === body.data_root);
  if (isMountPoint) return 'data_root_is_mount_point';
  return null;
}

/**
 * A stolen enrollment token must never bind an attacker-controlled endpoint
 * into region topology (design decision #2 — hosts background-PUT encoded
 * CAS bytes to these endpoints). The endpoint an admin approves has to be
 * something the box itself already told the CP it can answer on: either a
 * reported NIC address, or the address the inventory POST actually arrived
 * from (unspoofable — see inventorySourceIp).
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
 * `validate_listen` accepts ONLY a loopback or an RFC1918/ULA private
 * address, and `enroll_finish_install` then refuses loopback outright for a
 * managed enrollment. Both refusals fire on the box, in phase 2, AFTER the
 * cache directory has been created or the disk mkfs'd — so an endpoint the
 * box is going to reject has to be rejected here instead, at approval time,
 * or the admin gets a plan that looks accepted and a box that quietly dies
 * half-installed.
 *
 * This is the common case, not an exotic one: a stock cloud box reports its
 * PUBLIC address, and often a Tailscale 100.64/10 one as well, and both show
 * up in the panel's list of reported NICs as perfectly pickable options.
 *
 * Mirrors validate_listen's accepted classes (10/8, 192.168/16, 172.16-31/12,
 * fc00::/7, plus 127/8 and ::1 as loopback) with one deliberate tightening:
 * validate_listen tests ULA with the textual globs `[fc*`/`[fd*`, which also
 * accept a non-ULA address such as fc0::1. The leading byte is checked
 * properly here. Refusing slightly more than the box would costs an admin one
 * re-pick; the reverse costs a half-formatted disk.
 */
type EndpointHostClass = 'private' | 'loopback' | 'other';

function classifyEndpointHost(normalizedEndpoint: string): EndpointHostClass {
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
    return 'other';
  }
  if (version === 6) {
    // normalizeCacheEndpoint returns URL.host, so an IPv6 literal arrives in
    // WHATWG canonical form (lowercased, exactly one `::` run) —
    // `0:0:0:0:0:0:0:1` has already become `::1`, and a non-zero leading
    // hextet is always written out rather than compressed away.
    if (host === '::1') return 'loopback';
    const leadingByte = host.startsWith('::') ? 0 : parseInt(host.split(':')[0]!, 16) >> 8;
    if (leadingByte === 0xfc || leadingByte === 0xfd) return 'private';
    return 'other';
  }
  // validate_listen matches on the literal address, so a DNS name falls
  // through to its catch-all refusal — it is not something the box can bind.
  return 'other';
}

/**
 * The port the box will actually bind, derived exactly the way the installer
 * derives it when it splits the registered URL: `urlsplit().port or (443 if
 * https else 80)`. An endpoint written without a port is a 443 listener, not
 * a "default" the agent is free to reinterpret.
 */
function effectiveEndpointPort(normalizedEndpoint: string): number {
  const u = new URL(normalizedEndpoint);
  if (u.port) return Number(u.port);
  return u.protocol === 'https:' ? 443 : 80;
}

// The cache agent runs as the unprivileged `platinum-cache` service account
// under a unit with an EMPTY CapabilityBoundingSet and empty
// AmbientCapabilities (no CAP_NET_BIND_SERVICE, NoNewPrivileges=true), so a
// port below this is not something it binds slowly or badly — it cannot bind
// it at all, and crashloops. That failure lands after /register has consumed
// the one-time token and created the node row, which is the single worst
// place in the whole flow to discover the endpoint was unusable.
const MIN_UNPRIVILEGED_PORT = 1024;

function requireAdmin(c: any) {
  const auth = c.get('auth') as AuthCtx | undefined;
  return auth?.role === 'admin' ? null : c.json({ error: 'super-admin only' }, 403);
}

/**
 * Canonicalise and validate the cache data endpoint operators pre-authorise.
 * HTTPS is valid everywhere. Plain HTTP is restricted to the local process:
 * RFC1918 and provider-private networks are still networks, where enrollment
 * identities and short-lived grants can be observed or modified. Credentials,
 * query and fragment are rejected because an endpoint is configuration, never
 * a secret container.
 */
export function normalizeCacheEndpoint(raw: string): string {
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
      throw new Error('plain HTTP cache endpoints are allowed only on a literal loopback IP');
    }
  }
  return `${u.protocol}//${u.host}`;
}

/**
 * Public verifier material pinned by a cache node during authenticated
 * enrollment. Production deliberately has no process-local fallback: if the
 * stable signing seed is absent or malformed, registration must remain
 * retryable and must not consume the one-time enrollment credential.
 */
export function cacheGrantEnrollmentIdentity(): {
  data_plane_grant_public_key: string;
  data_plane_grant_active_kid: string;
  data_plane_grant_public_keys: Array<{ kid: string; public_key: string }>;
  data_plane_grant_purpose: typeof CACHE_GRANT_PURPOSE;
} | null {
  const publicKeys = cacheGrantPublicKeys();
  const active = publicKeys[0];
  if (!active) return null;
  return {
    // The singular field is retained for an orderly agent rollout. New agents
    // pin the versioned keyring; old agents continue to pin the active key.
    data_plane_grant_public_key: active.public_key,
    data_plane_grant_active_kid: active.kid,
    data_plane_grant_public_keys: publicKeys,
    data_plane_grant_purpose: CACHE_GRANT_PURPOSE,
  };
}

/**
 * Enrollment records the operator's intended ready state, but it is not proof
 * that the cache service is reachable yet. Topology only admits ready nodes
 * with a fresh heartbeat, so a null heartbeat keeps a half-installed node out
 * of discovery until its agent completes the first real health report.
 */
export function cacheNodeEnrollmentReadiness(): {
  state: 'ready';
  lastHeartbeat: null;
} {
  return { state: 'ready', lastHeartbeat: null };
}

/**
 * Draining removes a node from new topology, but does not tear down requests
 * whose at-most-45-second grant was already issued. Disabled is the immediate
 * security/incident stop and must close the data plane on the next heartbeat.
 */
export function cacheNodeShouldServeData(state: string): boolean {
  return state === 'ready' || state === 'draining';
}

/**
 * The one thing wrong with this node, or null.
 *
 * Deliberately separate from `healthy`. `healthy` is a freshness question —
 * "did this node beat in the last thirty seconds" — and answers false for a
 * node mid-restart, which is normal and not worth an operator's attention. A
 * fault is the node telling us something is wrong that will not fix itself.
 * Rendering the two as one badge is how "briefly restarting" and "its array
 * did not reassemble" came to look identical.
 *
 * Ordered by what an operator should act on first, and returns one rather than
 * a set: a node that has been silent for ten minutes is also reporting a stale
 * disk_healthy, and listing both invites chasing the wrong one.
 */
export function cacheNodeFault(
  row: { state: string; lastHeartbeat: Date | null; metadata: Record<string, unknown> | null },
  now = Date.now(),
): 'stale' | 'storage_guard' | 'disk' | 'refusing' | 'index_limited' | null {
  if (row.state !== 'ready') return null;
  const ageMs = row.lastHeartbeat ? now - row.lastHeartbeat.getTime() : Number.POSITIVE_INFINITY;
  if (ageMs >= CACHE_NODE_STALE_AFTER_MS) return 'stale';
  const metadata = row.metadata ?? {};
  const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';
  if (nonEmpty(metadata.storage_guard_error)) return 'storage_guard';
  if (metadata.disk_healthy === false) return 'disk';
  if (nonEmpty(metadata.serve_refusal)) return 'refusing';
  // Last, because it is the only one that is not an incident: the node is
  // serving correctly, just with a smaller index than it was configured for.
  if (nonEmpty(metadata.index_limited_by)) return 'index_limited';
  return null;
}

/**
 * Why a whole-filesystem node must not serve, from its own heartbeat. Null
 * when there is nothing wrong.
 *
 * Two cases, and the second is the one that needs saying. A node whose agent
 * REPORTS a guard failure is easy: it already refused locally, and this
 * mirrors the refusal so the control plane and the box agree. The other is a
 * node whose beat carries no storage_guard_mount at all. The agent sends that
 * field unconditionally once the guard is armed, so its absence on a node
 * registered in a whole-filesystem storage mode means the guard is NOT armed —
 * which is what deleting one line from /etc/platinum/cache-agent.env does. The
 * node then keeps its whole-filesystem capacity with nothing re-proving that
 * the filesystem under it is still its own, which is exactly the state this
 * design exists to make impossible.
 *
 * A shared-directory node never made the claim and is untouched: it reports
 * neither field, and nothing here applies to it.
 */
export function cacheNodeStorageGuardIssue(
  metadata: Record<string, unknown>,
  beat: { storage_guard_mount?: string; storage_guard_error?: string },
): string | null {
  if (beat.storage_guard_error) return beat.storage_guard_error;
  if (!WHOLE_FILESYSTEM_STORAGE_MODES.has(String(metadata.storage_mode ?? ''))) return null;
  if (typeof beat.storage_guard_mount === 'string' && beat.storage_guard_mount !== '') return null;
  return 'this node is sized to a whole filesystem but its agent reported no storage guard; '
    + 'the post-boot check that proves the filesystem is still the cache\'s own is not armed. '
    + 'Check PT_CACHE_STORAGE_GUARD_MOUNT in /etc/platinum/cache-agent.env and restart the agent';
}

function nodeView(row: typeof cacheNodes.$inferSelect) {
  const age = row.lastHeartbeat ? Math.max(0, (Date.now() - row.lastHeartbeat.getTime()) / 1000) : null;
  return {
    id: row.id,
    label: row.label,
    region: row.region,
    endpoint: row.endpoint,
    state: row.state,
    capacity_bytes: row.capacityBytes,
    used_bytes: row.usedBytes,
    weight: row.weight,
    last_heartbeat: row.lastHeartbeat?.toISOString() ?? null,
    heartbeat_age_seconds: age === null ? null : Math.round(age),
    healthy: row.state === 'ready' && age !== null && age < 30,
    // Distinct from `healthy`: a fault is the node reporting something wrong
    // that will not fix itself, not merely a beat it has not sent yet.
    fault: cacheNodeFault(row),
    // Depooled from host topology by the hysteretic health check. A node can
    // be depooled while still looking fresh, and vice versa during the window.
    topology_depooled: (row.metadata as Record<string, unknown> | null)?.topology_depooled === true,
    agent_version: row.agentVersion,
    metadata: row.metadata,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

// endpoint/capacity_bytes are OPTIONAL: omitting both mints a DISCOVERY token
// (the normal admin-panel flow — the box hasn't been chosen yet, so there is
// no topology to bind). Supplying both keeps the legacy behaviour byte-
// identical. One-without-the-other is refused below: a partial topology
// claim at mint time is a config error, not a mode selection.
const TokenBody = z.object({
  node_id: z.string().regex(/^cache_[A-Za-z0-9_-]{8,80}$/).optional(),
  label: z.string().trim().min(1).max(120),
  region: z.string().trim().min(1).max(64),
  endpoint: z.string().trim().min(1).max(512).optional(),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA.optional(),
  weight: z.number().int().min(1).max(10_000).default(100),
  ttl_seconds: z.number().int().min(60).max(TOKEN_MAX_TTL_S).default(TOKEN_TTL_S),
}).refine((b) => (b.endpoint === undefined) === (b.capacity_bytes === undefined), {
  message: 'endpoint and capacity_bytes must be supplied together, or both omitted to mint a discovery-mode token',
  path: ['endpoint'],
});

// The disk-preparation guards (see the onboarding contract) require the plan
// to address a device the way the box itself can address it stably, and to
// carry a filesystem label the box's own shell can interpolate safely.
const PlanDeviceBody = z.object({
  target_kind: z.literal('device'),
  device_by_id: z.string().trim().max(256).regex(DEVICE_BY_ID_RE, 'device must be addressed as /dev/disk/by-id/<...> — not a bare sdX/nvmeXnY'),
  // A whole DISK is identified by serial + WWN + model + size, and all four are
  // required. An md array has none of them: it is identified by the array UUID
  // its by-id link carries, its size, and device_members — which pins the
  // physical disks underneath and is therefore a stronger fingerprint, not a
  // weaker one. The emptiness is allowed for exactly that target and nothing
  // else; see PlanBody's superRefine, which is where the two are tied together.
  device_serial: z.string().trim().max(256),
  device_wwn: z.string().trim().max(256),
  device_size_bytes: z.number().int().positive().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  device_model: z.string().trim().max(256),
  // What an md target's members are, as the box itself identified them (see
  // deviceMemberIds). Sorted and de-duped here so the plan the box fetches
  // carries the one canonical string it re-derives and compares verbatim.
  device_members: z.array(z.string().trim().min(1).max(256)).max(32).optional()
    .transform((v) => (v === undefined ? undefined : [...new Set(v)].sort())),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  weight: z.number().int().min(1).max(10_000).default(100),
  filesystem_label: z.string().trim().regex(FILESYSTEM_LABEL_RE).optional(),
}).strict();

// "Use existing storage" (contract addendum): no mkfs, no mount, no fstab,
// no device fingerprint at all — a dedicated subdirectory under a filesystem
// the box already has mounted. mount/data_root get the same absolute-path,
// no-whitespace discipline as the device fields above; the `..`-segment and
// under-the-chosen-mount checks are structural (don't need the box's
// inventory) and live in superRefine below, next to where they're readable
// together. The mount-was-actually-reported / read-only / 70%-of-available /
// data-root-is-a-mount-point checks DO need the inventory and live in plan
// approval's transaction (directoryPlanIssue).
const PlanDirectoryBody = z.object({
  target_kind: z.literal('directory'),
  mount: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_RE, 'mount must be an absolute path'),
  data_root: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_RE, 'data_root must be an absolute path with no whitespace'),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  weight: z.number().int().min(1).max(10_000).default(100),
}).strict();

// target_kind defaults to 'device' when the admin panel (or an older caller)
// omits it entirely — see the route handler, which injects the default
// before parsing — so nothing already written against the pre-addendum
// device-only contract breaks. discriminatedUnion needs plain ZodObject
// members, so the data_root structural checks are a superRefine on the
// union rather than a .refine() on PlanDirectoryBody itself.
const PlanBody = z.discriminatedUnion('target_kind', [PlanDeviceBody, PlanDirectoryBody]).superRefine((body, ctx) => {
  if (body.target_kind === 'device') {
    const isMd = isMdDeviceByIdPath(body.device_by_id);
    if (isMd) {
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

/**
 * The states an operator edit may start from. 'disabled' is absent: disable
 * revoked the node's credentials, and only a fresh enrollment brings it back.
 * Every write that must not touch a disabled node carries this in its WHERE,
 * because a check on an earlier read loses to a disable that commits in
 * between: the PATCH below used to write state='ready' over it.
 */
export const CACHE_NODE_EDITABLE_STATES = ['registering', 'ready', 'draining'] as const;
const DISABLED_NODE_ERROR = 'a disabled node has revoked credentials; mint a new enrollment token instead';

const PatchBody = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  weight: z.number().int().min(1).max(10_000).optional(),
  state: z.enum(['ready', 'draining']).optional(),
}).strict();

// capacity_bytes stays on this list deliberately, even though a RAISE is now
// possible: it has its own route (POST .../capacity) with its own validation
// and its own audit action, so every capacity change in the log has exactly
// one unambiguous shape. A generic PATCH that sometimes edits capacity and
// sometimes refuses it would make the trail worse, not better.
const CACHE_NODE_STATIC_PATCH_FIELDS = new Set([
  'id', 'node_id', 'region', 'endpoint', 'capacity_bytes', 'used_bytes',
  'agent_version', 'metadata', 'last_heartbeat',
]);

const CapacityRaiseBody = z.object({
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
}).strict();

// A raise is validated against what the node last told us about its own disk.
// Two heartbeat intervals (the agent beats every 5s and fails closed after
// 30s) is generous enough to survive a blip and tight enough that the numbers
// describe the box as it is now, not as it was before someone filled the disk.
const CAPACITY_TELEMETRY_MAX_AGE_MS = 120_000;

/**
 * The largest capacity a node may be raised to, from its own last heartbeat.
 *
 * Same 70%-of-free basis plan approval already enforces (directoryPlanIssue),
 * corrected for the bytes the cache itself is already occupying: the agent
 * reports FREE space, and the cache's own objects are not free. At plan time
 * used_bytes is 0, so this is the identical formula.
 */
export function cacheNodeCapacityCeiling(availableBytes: number, usedBytes: number): number {
  return Math.floor(0.7 * (availableBytes + usedBytes));
}

/**
 * Storage modes whose filesystem belongs to the cache alone, so a raise is
 * bounded by the filesystem's SIZE rather than by 70% of its free space.
 *
 * 'device' is the only such mode, and it always was one: a device-mode node is
 * a block device the installer itself formatted and mounted at the cache's
 * data root, so the property is true by construction rather than asserted.
 * Capping it at 70% of free space left nearly a third of a disk the cache
 * already owns unusable for no reason anyone could act on. 'directory' — a
 * subdirectory on a filesystem the OS also uses — keeps the 70% rule, which is
 * exactly what that rule is for.
 */
export const WHOLE_FILESYSTEM_STORAGE_MODES = new Set(['device']);

/**
 * The ceiling a raise is validated against, from the node's own last
 * heartbeat. Returns null when the telemetry cannot support any ceiling, so
 * the caller refuses rather than guessing.
 */
export function cacheNodeRaiseCeiling(
  metadata: Record<string, unknown>,
  usedBytes: number,
): { ceilingBytes: number; basis: 'filesystem_size' | 'available_fraction' } | null {
  const total = metadata.filesystem_total_bytes;
  if (WHOLE_FILESYSTEM_STORAGE_MODES.has(String(metadata.storage_mode ?? '')) &&
      typeof total === 'number' && Number.isFinite(total) && total > 0) {
    // The store will not spend the last min_free_bytes of the filesystem, so
    // they are not capacity: a budget that only fits by eating the floor ends
    // in permanent 507s once the node is full. The node reports the floor on
    // every heartbeat, and the caller has already checked the beat is fresh;
    // an agent that predates the field leaves the ceiling at the raw size,
    // which is exactly the behaviour it had before.
    const minFree = metadata.min_free_bytes;
    const floor = typeof minFree === 'number' && Number.isFinite(minFree) && minFree > 0 ? minFree : 0;
    return { ceilingBytes: Math.max(0, Math.floor(total - floor)), basis: 'filesystem_size' };
  }
  const available = metadata.filesystem_available_bytes;
  if (typeof available !== 'number' || !Number.isFinite(available)) return null;
  return { ceilingBytes: cacheNodeCapacityCeiling(available, usedBytes), basis: 'available_fraction' };
}

// A cache node's machine credential, revoked, and the revoke announced to every
// control-plane process (authInvalidation.ts) in the same transaction. Both
// tables are GLOBAL and the node row is REGIONAL (db/ownership.ts), so every
// caller runs this through inGlobalHalf (db/global.ts), after its regional half
// has found the node: in one database it is part of the caller's transaction,
// exactly as before; on a regional control plane it commits in the home
// database first. Before, it rode the regional transaction there and failed
// 42501, taking the disable/delete down with it — the node stayed, and so did
// its live key (machineCredentials.regional.int.test.ts). Returns the
// prefixes, for the post-commit local evict.
async function revokeCacheNodeKeys(g: DbTx, nodeId: string): Promise<string[]> {
  const keys = await g.update(apiKeys).set({ revokedAt: new Date() }).where(and(
    eq(apiKeys.cacheNodeId, nodeId), isNull(apiKeys.revokedAt),
  )).returning({ prefix: apiKeys.prefix });
  await recordAuthInvalidations(g, keys.map((k) => authCacheKey.apiKey(k.prefix)));
  return keys.map((k) => k.prefix);
}

export const cacheNodesAdminRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .route('/', cacheNodeRollRoutes({
    findNode: async (id) => (await db.select({ state: cacheNodes.state }).from(cacheNodes).where(eq(cacheNodes.id, id)).limit(1))[0],
    audit: (c, id, metadata) => audit(c, 'cache_node.roll', { sync: true, resourceType: 'cache_node', resourceId: id, metadata }),
  }))
  // Merged view: registered cache_nodes rows PLUS synthesized pending entries
  // from unused, unexpired bootstrap-token rows. One poll endpoint for the
  // whole lifecycle (discovery -> plan -> install -> registered) so the admin
  // panel's 5s poll never has to fan out to a second route to see a box that
  // hasn't registered yet.
  .get('/cache-nodes', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const now = new Date();
    const [registeredRows, pendingRows] = await Promise.all([
      db.select().from(cacheNodes).orderBy(desc(cacheNodes.createdAt)),
      db.select().from(cacheNodeBootstrapTokens).where(and(
        isNull(cacheNodeBootstrapTokens.usedAt),
        gt(cacheNodeBootstrapTokens.expiresAt, now),
      )).orderBy(desc(cacheNodeBootstrapTokens.createdAt)),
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
      install_stage: r.installStage,
      install_stage_at: r.installStageAt?.toISOString() ?? null,
      inventory: r.inventory,
      inventory_source_ip: r.inventorySourceIp,
      inventory_reported_at: r.inventoryReportedAt?.toISOString() ?? null,
      expires_at: r.expiresAt.toISOString(),
      created_at: r.createdAt.toISOString(),
    }));
    return c.json({ nodes: [...registered, ...pending] });
  })

  // Where compute hosts' CAS chunks came from (L1 / L2 / S3 / trash) and how
  // their L2 requests went, summed from the hourly rollup of heartbeat totals.
  .get('/cache-nodes/tier-stats', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const window = c.req.query('window') ?? '24h';
    if (!Object.hasOwn(CAS_TIER_WINDOWS, window)) {
      return c.json({ error: `window must be one of ${Object.keys(CAS_TIER_WINDOWS).join(', ')}` }, 400);
    }
    return c.json(await readCasTierStats(window as CasTierWindow));
  })

  // What each node holds: age and idle profile, never-read and dead shares,
  // and how much of it compute hosts already hold in L1 (cacheNodeInsight.ts).
  .get('/cache-nodes/insight', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    return c.json(await readCacheNodeInsight());
  })

  // Mint an enrollment token. The response intentionally returns no shell
  // command: callers feed token_returned_once to the installer over stdin or a
  // protected environment channel, never a URL, argv or process listing.
  //
  // DISCOVERY mode (endpoint/capacity_bytes both omitted) is the normal
  // admin-panel path: the operator hasn't picked a box yet, so there is no
  // topology to bind. The box's inventory + an admin's plan approval (see
  // POST .../plan below) fill endpoint/capacity in later. Supplying both up
  // front (PRECONFIGURED / legacy mode) keeps today's behaviour exactly.
  .post('/cache-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let body: z.infer<typeof TokenBody>;
    try { body = TokenBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const discovery = body.endpoint === undefined;
    let endpoint: string | null = null;
    if (!discovery) {
      try { endpoint = normalizeCacheEndpoint(body.endpoint!); }
      catch (e: any) { return c.json({ error: e.message }, 400); }
    }

    // Refuse before creating a live one-time credential when registration cannot
    // possibly finish. This keeps an operator from provisioning hardware only to
    // discover the missing signer at the final enrollment request.
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }
    // Same posture as the signer check above, one line down: refuse before
    // hardware is touched (an operator drives to a datacenter, paste-runs the
    // installer) rather than stranding a burned token on a CP that can't yet
    // serve the agent binary the box needs to enroll.
    if (!existsSync(cacheAgentBinaryPath())) {
      return c.json({ error: 'cache-agent binary not ready: dist/cache-agent missing on CP' }, 503);
    }

    const nodeId = body.node_id ?? `cache_${ulid()}`;
    const now = new Date();
    const id = `ctok_${ulid()}`;
    const plaintext = `ctok_${b32(24).toLowerCase()}`;
    const expiresAt = new Date(now.getTime() + body.ttl_seconds * 1000);
    const auth = c.get('auth');
    const tokenHash = await sha256Hex(plaintext);
    const conflict = await db.transaction(async (tx) => {
      // Two CP replicas can receive the same admin request concurrently. Lock
      // both identities before checking so the one-time-token invariant is a
      // database property of this mutation, not a best-effort preflight.
      // Discovery mode has no endpoint yet, so there is nothing to lock or
      // probe on that axis — those two steps move to plan approval instead.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-enroll:${nodeId}`}))`);
      if (!discovery) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-endpoint:${endpoint}`}))`);
      }
      const [existingNode] = await tx.select().from(cacheNodes).where(eq(cacheNodes.id, nodeId)).limit(1);
      if (existingNode && existingNode.state !== 'disabled') {
        return `cache node ${nodeId} already exists and must be disabled before re-enrollment`;
      }
      if (!discovery) {
        // Same `disabled` carve-out as the node-id probe directly above, and
        // as plan approval's endpoint probe — "disable the node, then enroll
        // a replacement" has to work on the preconfigured path too, not only
        // through the admin panel's discovery flow. Without it a scripted
        // re-enrollment against the same endpoint 409s forever with DELETE as
        // the only escape. Register's endpoint-scoped supersede is mode-
        // agnostic, so it retires the predecessor here exactly as it does for
        // a discovery enrollment.
        const [endpointOwner] = await tx.select({ id: cacheNodes.id, state: cacheNodes.state }).from(cacheNodes)
          .where(and(eq(cacheNodes.endpoint, endpoint!), ne(cacheNodes.id, nodeId))).limit(1);
        if (endpointOwner && endpointOwner.state !== 'disabled') {
          return `endpoint is already owned by ${endpointOwner.id}`;
        }
      }
      const [pendingNode] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.nodeId, nodeId), isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingNode) return `cache node ${nodeId} already has an unused enrollment token`;
      if (!discovery) {
        const [pendingEndpoint] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
          .where(and(eq(cacheNodeBootstrapTokens.endpoint, endpoint!), ne(cacheNodeBootstrapTokens.nodeId, nodeId),
            isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
        if (pendingEndpoint) return 'endpoint already has an unused enrollment token';
      }
      await tx.insert(cacheNodeBootstrapTokens).values({
        id, tokenHash, nodeId, label: body.label, region: body.region,
        endpoint: discovery ? null : endpoint,
        capacityBytes: discovery ? null : body.capacity_bytes,
        weight: body.weight,
        createdBy: auth.userId ?? 'admin-token', expiresAt,
      });
      return null;
    });
    if (conflict) return c.json({ error: conflict }, 409);
    await audit(c, 'cache_node.bootstrap_token_created', {
      sync: true, resourceType: 'cache_node', resourceId: nodeId,
      metadata: {
        token_id: id, region: body.region, mode: discovery ? 'discovery' : 'preconfigured',
        expires_at: expiresAt.toISOString(),
        ...(discovery ? {} : { endpoint, capacity_bytes: body.capacity_bytes, weight: body.weight }),
      },
    });
    const apiUrl = publicApiUrlForHost(c.req.header('host'));
    // Temp file, not process substitution: /dev/fd/N from `bash <(curl …)`
    // does not reliably survive `sudo`. The token travels only on stdin —
    // never argv, never an env file, never shell history.
    const installCommand = [
      `curl -fsSLo /tmp/pt-cache-install.sh ${apiUrl}/install-cache-node.sh`,
      `read -rsp 'Paste enrollment token: ' PT_TOK; echo`,
      `printf '%s' "$PT_TOK" | sudo bash /tmp/pt-cache-install.sh \\`,
      `  --control-plane ${apiUrl} --node ${nodeId} --enroll --token-stdin`,
      `unset PT_TOK`,
    ].join('\n');
    return c.json({
      id,
      node_id: nodeId,
      expires_at: expiresAt.toISOString(),
      token_returned_once: plaintext,
      mode: discovery ? 'discovery' as const : 'preconfigured' as const,
      install_command: installCommand,
      enrollment: {
        method: 'POST',
        path: '/internal/cache-nodes/register',
        transport: 'Authorization: Bearer (installer reads token from stdin or a protected environment file; never URL/argv)',
      },
    }, 201);
  })

  // Bind topology to a token: the ONLY place endpoint/capacity_bytes are set
  // for a discovery-mode enrollment, and an audited admin action (design
  // decision #2 — never self-reported by the node at register time). Moves
  // the advisory locks and all four uniqueness probes from mint here, because
  // topology isn't known until now.
  .post('/cache-nodes/enrollments/:tokenId/plan', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const tokenId = c.req.param('tokenId');
    let body: z.infer<typeof PlanBody>;
    try {
      const raw = await c.req.json();
      // target_kind defaults to 'device' when absent — see PlanBody's
      // comment. Anyone (UI or otherwise) still posting the pre-addendum,
      // device-only shape keeps working with no client change required.
      const withDefaultKind = (raw && typeof raw === 'object' && !Array.isArray(raw) && !('target_kind' in raw))
        ? { ...raw, target_kind: 'device' }
        : raw;
      body = PlanBody.parse(withDefaultKind);
    } catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let endpoint: string;
    try { endpoint = normalizeCacheEndpoint(body.endpoint); }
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
      | { kind: 'endpoint_privileged_port'; port: number }
      | { kind: 'mount_not_reported' }
      | { kind: 'read_only_mount' }
      | { kind: 'capacity_exceeds_available' }
      | { kind: 'data_root_is_mount_point' }
      | { kind: 'conflict'; message: string }
      | { kind: 'ok'; nodeId: string; supersedes: string | null; row: typeof cacheNodeBootstrapTokens.$inferSelect };

    const outcome: PlanOutcome = await db.transaction(async (tx): Promise<PlanOutcome> => {
      const [tokenRow] = await tx.select().from(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.id, tokenId)).limit(1);
      if (!tokenRow) return { kind: 'not_found' };
      const nodeId = tokenRow.nodeId;

      // Same two locks, same fixed order (node then endpoint), that the
      // legacy mint path used to take up front — moved here because topology
      // isn't decided until now.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-enroll:${nodeId}`}))`);
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`cache-endpoint:${endpoint}`}))`);

      if (tokenRow.usedAt) return { kind: 'used' };
      if (tokenRow.expiresAt.getTime() <= now.getTime()) return { kind: 'expired' };
      if (tokenRow.expiresAt.getTime() - now.getTime() < MIN_PLAN_TTL_MS) return { kind: 'expiring_soon' };
      if (tokenRow.plan) return { kind: 'already_planned' };
      if (!tokenRow.inventory) return { kind: 'no_inventory' };
      if (body.target_kind === 'device') {
        const device = inventoryPlanDevice(tokenRow.inventory, body);
        if (!device) return { kind: 'device_not_in_inventory' };
        // The label the box would use for THIS plan, so the "our own crashed
        // apply" carve-out is computed against the same string phase 2's
        // is_our_own_prior_format will compare.
        const blocked = inventoryDeviceBlockedReason(device, body.filesystem_label || DEFAULT_CACHE_FILESYSTEM_LABEL);
        if (blocked) {
          return {
            kind: 'device_blocked_in_inventory',
            reason: blocked,
            device: String(device?.name ? `/dev/${device.name}` : body.device_by_id),
          };
        }
      }
      if (!endpointReportedByBox(endpoint, tokenRow.inventory, tokenRow.inventorySourceIp)) return { kind: 'endpoint_not_reported' };
      // "The box reported it" is necessary but not sufficient: the box also
      // reports its public NIC and its 100.64/10 tailnet address, and its own
      // installer will bind neither. Ordered AFTER the reported-by-box probe
      // so the more fundamental "you invented this address" answer still wins
      // when both are true. See classifyEndpointHost.
      const hostClass = classifyEndpointHost(endpoint);
      if (hostClass === 'loopback') return { kind: 'endpoint_loopback' };
      if (hostClass !== 'private') return { kind: 'endpoint_not_private' };
      const effectivePort = effectiveEndpointPort(endpoint);
      if (effectivePort < MIN_UNPRIVILEGED_PORT) return { kind: 'endpoint_privileged_port', port: effectivePort };
      if (body.target_kind === 'directory') {
        const issue = directoryPlanIssue(body, tokenRow.inventory);
        if (issue) return { kind: issue };
      }

      // The four probes moved verbatim from the mint path's legacy branch
      // above. `pendingNode` excludes THIS row by id: at mint time the row
      // being inserted didn't exist yet, so there was nothing to exclude;
      // here it already does (it's the very token being approved) and would
      // otherwise always match itself. `pendingEndpoint` needs no such
      // exclusion — it already only matches OTHER nodes' tokens.
      const [existingNode] = await tx.select().from(cacheNodes).where(eq(cacheNodes.id, nodeId)).limit(1);
      if (existingNode && existingNode.state !== 'disabled') {
        return { kind: 'conflict', message: `cache node ${nodeId} already exists and must be disabled before re-enrollment` };
      }
      // Same `disabled` carve-out the node-id probe directly above already
      // makes, for the same reason. The product's documented recovery is
      // "disable the node, then mint a token and enroll a replacement" (see
      // PATCH /cache-nodes/:id's immutability detail) — but a replacement
      // gets a NEW node id, so without this the disabled predecessor keeps
      // owning the endpoint and that path 409s forever, with DELETE as the
      // only escape. Disabled is terminal: PATCH cannot bring a node back,
      // and /disable already revoked every credential it had. Any other
      // state is a live node and still wins the endpoint.
      const [endpointOwner] = await tx.select({ id: cacheNodes.id, state: cacheNodes.state }).from(cacheNodes)
        .where(and(eq(cacheNodes.endpoint, endpoint), ne(cacheNodes.id, nodeId))).limit(1);
      if (endpointOwner && endpointOwner.state !== 'disabled') {
        return { kind: 'conflict', message: `endpoint is already owned by ${endpointOwner.id}` };
      }
      // Approval is the admin's audited decision, so it is the moment they
      // are owed the consequence: this endpoint has a disabled owner, and
      // registering the replacement will retire that row. The probe above
      // already knows which node it is — carrying it into the response and
      // the audit costs nothing and is the difference between "approved" and
      // "approved, and here is what it will cost you".
      const supersedes = endpointOwner?.id ?? null;
      const [pendingNode] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.nodeId, nodeId), isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, now), ne(cacheNodeBootstrapTokens.id, tokenId))).limit(1);
      if (pendingNode) return { kind: 'conflict', message: `cache node ${nodeId} already has another unused enrollment token` };
      // The `disabled` carve-out above deliberately does NOT extend to this
      // probe: a bootstrap token has no state to be disabled, and the row it
      // matches is an unused, unexpired token whose box may still be mid-
      // install on this very endpoint. `install_failed` is not a substitute
      // either — the box retries phase 2 against the same token.
      const [pendingEndpoint] = await tx.select({ id: cacheNodeBootstrapTokens.id }).from(cacheNodeBootstrapTokens)
        .where(and(eq(cacheNodeBootstrapTokens.endpoint, endpoint), ne(cacheNodeBootstrapTokens.nodeId, nodeId),
          isNull(cacheNodeBootstrapTokens.usedAt), gt(cacheNodeBootstrapTokens.expiresAt, now))).limit(1);
      if (pendingEndpoint) return { kind: 'conflict', message: 'endpoint already has an unused enrollment token' };

      const plan = body.target_kind === 'directory'
        ? {
            target_kind: 'directory' as const,
            mount: body.mount,
            data_root: body.data_root,
          }
        : {
            target_kind: 'device' as const,
            device_by_id: body.device_by_id,
            device_serial: body.device_serial,
            device_wwn: body.device_wwn,
            device_size_bytes: body.device_size_bytes,
            device_model: body.device_model,
            ...(body.device_members && body.device_members.length > 0
              ? { device_members: body.device_members } : {}),
            ...(body.filesystem_label ? { filesystem_label: body.filesystem_label } : {}),
          };
      // Single-approval guard as a database property, not just the checks
      // above: plan IS NULL AND used_at IS NULL AND expires_at > now() all
      // re-asserted in the WHERE, atomically with the write. The advisory
      // lock already serializes concurrent approvals of the SAME node, so
      // this is defense in depth — same belt-and-suspenders shape as
      // /register's claim UPDATE below.
      const [updated] = await tx.update(cacheNodeBootstrapTokens).set({
        endpoint, capacityBytes: body.capacity_bytes, weight: body.weight,
        plan, planApprovedAt: now, planApprovedBy: auth.userId ?? 'admin-token',
      }).where(and(
        eq(cacheNodeBootstrapTokens.id, tokenId),
        isNull(cacheNodeBootstrapTokens.plan),
        isNull(cacheNodeBootstrapTokens.usedAt),
        gt(cacheNodeBootstrapTokens.expiresAt, now),
      )).returning();
      if (!updated) return { kind: 'already_planned' };
      return { kind: 'ok', nodeId, supersedes, row: updated };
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
          // The remedy is spelled out because the box cannot offer it: phase 2
          // refuses a signature after the one-time token is already consumed,
          // and its --allow-wipe-signatures escape needs a serial typed at an
          // interactive terminal that the systemd oneshot does not have.
          has_signature: `it already carries a filesystem or partition table — clear it with \`wipefs -a ${outcome.device}\` on the box, then mint a fresh token and re-run the installer`,
          // A hostname-pinned array does not auto-assemble after a rename or a
          // reimage. A node sized to a whole filesystem would come back one
          // boot later to a bare directory on the root disk.
          foreign_homehost: `the array is assembled under another host's homehost — re-stamp it with \`mdadm --assemble --update=homehost --homehost=any ${outcome.device}\` on the box, then mint a fresh token and re-run the installer`,
        }[outcome.reason],
        reason: outcome.reason,
      }, 400);
      case 'endpoint_not_reported': return c.json({ error: 'endpoint must match a reported NIC address or the address the inventory was sent from' }, 400);
      case 'endpoint_loopback': return c.json({
        error: 'endpoint must not be a loopback address',
        detail: 'the installer refuses a loopback plan endpoint for a managed enrollment — pick a private-network NIC the region\'s compute hosts can reach',
      }, 400);
      case 'endpoint_not_private': return c.json({
        error: 'endpoint host must be an RFC1918/ULA private address (10.x, 172.16-31.x, 192.168.x, or fc00::/7)',
        detail: 'the installer binds this address verbatim and accepts no other class, so a public or carrier-grade-NAT address (100.64/10 — a Tailscale address, for example) is refused on the box after the disk has already been prepared',
      }, 400);
      case 'endpoint_privileged_port': return c.json({
        error: `endpoint port ${outcome.port} is privileged and cannot be bound`,
        detail: 'the cache agent runs as an unprivileged service account with an empty CapabilityBoundingSet, so it cannot bind a port below 1024; an endpoint with no explicit port means 443 — choose an explicit port of 1024 or above',
      }, 400);
      case 'mount_not_reported': return c.json({ error: 'the selected mount is not present in the reported filesystems' }, 400);
      case 'read_only_mount': return c.json({ error: 'the selected filesystem is read-only' }, 400);
      case 'capacity_exceeds_available': return c.json({ error: 'capacity_bytes exceeds 70% of the reported available bytes on that filesystem' }, 400);
      case 'data_root_is_mount_point': return c.json({ error: 'data_root must be a dedicated subdirectory, not a mount point' }, 400);
      case 'conflict': return c.json({ error: outcome.message }, 409);
    }

    await audit(c, 'cache_node.enrollment_plan_approved', {
      sync: true, resourceType: 'cache_node', resourceId: outcome.nodeId,
      metadata: {
        token_id: tokenId, endpoint, capacity_bytes: body.capacity_bytes, weight: body.weight,
        target_kind: body.target_kind,
        ...(outcome.supersedes ? { supersedes: outcome.supersedes } : {}),
        ...(body.target_kind === 'directory'
          ? { mount: body.mount, data_root: body.data_root }
          : {
              device_by_id: body.device_by_id,
              device_serial: body.device_serial,
              ...(body.device_members && body.device_members.length > 0
                ? { device_members: body.device_members } : {}),
            }),
      },
    });
    return c.json({
      ok: true,
      id: tokenId,
      node_id: outcome.nodeId,
      endpoint,
      // Null on every ordinary approval. Non-null means the endpoint has a
      // disabled owner that registering this node will retire — surfaced so
      // the panel can say so on the approval it just took, rather than the
      // operator discovering the row is gone afterwards.
      supersedes: outcome.supersedes,
      capacity_bytes: body.capacity_bytes,
      weight: body.weight,
      plan: outcome.row.plan,
      plan_approved_at: outcome.row.planApprovedAt!.toISOString(),
    });
  })

  .get('/cache-nodes/bootstrap-tokens', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const rows = await db.select({
      id: cacheNodeBootstrapTokens.id,
      nodeId: cacheNodeBootstrapTokens.nodeId,
      label: cacheNodeBootstrapTokens.label,
      region: cacheNodeBootstrapTokens.region,
      endpoint: cacheNodeBootstrapTokens.endpoint,
      capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
      weight: cacheNodeBootstrapTokens.weight,
      createdBy: cacheNodeBootstrapTokens.createdBy,
      expiresAt: cacheNodeBootstrapTokens.expiresAt,
      usedAt: cacheNodeBootstrapTokens.usedAt,
      usedByCacheNodeId: cacheNodeBootstrapTokens.usedByCacheNodeId,
      createdAt: cacheNodeBootstrapTokens.createdAt,
    }).from(cacheNodeBootstrapTokens).orderBy(desc(cacheNodeBootstrapTokens.createdAt)).limit(100);
    return c.json(rows.map((r) => ({
      id: r.id, node_id: r.nodeId, label: r.label, region: r.region, endpoint: r.endpoint,
      capacity_bytes: r.capacityBytes, weight: r.weight, created_by: r.createdBy,
      expires_at: r.expiresAt.toISOString(), used_at: r.usedAt?.toISOString() ?? null,
      used_by_cache_node_id: r.usedByCacheNodeId, created_at: r.createdAt.toISOString(),
    })));
  })

  .delete('/cache-nodes/bootstrap-tokens/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const [row] = await db.delete(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.id, id))
      .returning({ id: cacheNodeBootstrapTokens.id, nodeId: cacheNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'token not found' }, 404);
    await audit(c, 'cache_node.bootstrap_token_deleted', { sync: true, resourceType: 'cache_node', resourceId: row.nodeId, metadata: { token_id: id } });
    return c.json({ ok: true });
  })

  .patch('/cache-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let rawBody: unknown;
    try { rawBody = await c.req.json(); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: String(e) }, 400); }
    if (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) {
      const forbidden = Object.keys(rawBody as Record<string, unknown>)
        .filter((field) => CACHE_NODE_STATIC_PATCH_FIELDS.has(field));
      if (forbidden.length) {
        return c.json({
          error: 'cache node identity is immutable after enrollment',
          detail: 'disable this node, then create a new bootstrap token and re-enroll a replacement to change region, endpoint, capacity, or other agent identity',
          forbidden_fields: forbidden,
        }, 400);
      }
    }
    let body: z.infer<typeof PatchBody>;
    try { body = PatchBody.parse(rawBody); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    if (!Object.keys(body).length) return c.json({ error: 'no fields to update' }, 400);
    const id = c.req.param('id');
    const [current] = await db.select().from(cacheNodes).where(eq(cacheNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'cache node not found' }, 404);
    if (current.state === 'disabled') {
      return c.json({ error: 'a disabled node has revoked credentials; mint a new enrollment token instead' }, 409);
    }
    const updates: Partial<typeof cacheNodes.$inferInsert> = { updatedAt: new Date() };
    if (body.label !== undefined) updates.label = body.label;
    if (body.weight !== undefined) updates.weight = body.weight;
    if (body.state !== undefined) updates.state = body.state;
    try {
      const [row] = await db.update(cacheNodes).set(updates)
        .where(and(eq(cacheNodes.id, id), inArray(cacheNodes.state, [...CACHE_NODE_EDITABLE_STATES]))).returning();
      // Matched nothing: disabled (or deleted) since the read above.
      if (!row) return c.json({ error: DISABLED_NODE_ERROR }, 409);
      await audit(c, 'cache_node.updated', { sync: true, resourceType: 'cache_node', resourceId: id,
        metadata: { fields: Object.keys(body) } });
      return c.json(nodeView(row));
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'endpoint already registered' }, 409);
      throw e;
    }
  })

  // Raise a node's byte budget without re-enrolling it.
  //
  // Capacity was immutable because there was no way to tell a running node
  // about a change, and because LOWERING is actively dangerous: the DB check
  // cache_nodes_used_within_capacity_ck rejects a capacity below used_bytes,
  // and the heartbeat handler 400s any beat reporting more used than the row
  // allows — after which the agent fails closed and turns itself dark. All of
  // that is preserved. Only the raise direction opens, and only up to what the
  // node's own telemetry says its disk can hold.
  .post('/cache-nodes/:id/capacity', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    let body: z.infer<typeof CapacityRaiseBody>;
    try { body = CapacityRaiseBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const id = c.req.param('id');
    const [current] = await db.select().from(cacheNodes).where(eq(cacheNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'cache node not found' }, 404);
    if (current.state === 'disabled') {
      return c.json({ error: 'a disabled node has revoked credentials; mint a new enrollment token instead' }, 409);
    }
    if (body.capacity_bytes <= current.capacityBytes) {
      return c.json({
        error: 'capacity can be raised but not lowered; lowering would force mass eviction and invalidate used_bytes accounting — re-enroll to shrink',
        current_capacity_bytes: current.capacityBytes,
      }, 400);
    }
    // Without fresh filesystem telemetry there is nothing to validate against,
    // and approving a raise on numbers of unknown age is how a node ends up
    // promising more space than its disk has. Same freshness gate for both
    // bases — what the numbers mean differs, how stale they may be does not.
    const metadata = (current.metadata ?? {}) as Record<string, unknown>;
    const heartbeatAgeMs = current.lastHeartbeat ? Math.max(0, Date.now() - current.lastHeartbeat.getTime()) : null;
    const ceiling = heartbeatAgeMs !== null && heartbeatAgeMs <= CAPACITY_TELEMETRY_MAX_AGE_MS
      ? cacheNodeRaiseCeiling(metadata, current.usedBytes) : null;
    if (!ceiling) {
      return c.json({
        error: 'node telemetry is stale; cannot validate the new capacity',
        detail: 'the node must have reported filesystem_available_bytes within the last 120 seconds',
        heartbeat_age_seconds: heartbeatAgeMs === null ? null : Math.round(heartbeatAgeMs / 1000),
      }, 409);
    }
    const ceilingBytes = ceiling.ceilingBytes;
    if (body.capacity_bytes > ceilingBytes) {
      return c.json({
        error: ceiling.basis === 'filesystem_size'
          ? 'capacity_bytes exceeds the size of the filesystem this node owns'
          : 'capacity_bytes exceeds 70% of the reported available bytes on that filesystem',
        ceiling_bytes: ceilingBytes,
      }, 400);
    }
    const [row] = await db.update(cacheNodes)
      .set({ capacityBytes: body.capacity_bytes, updatedAt: new Date() })
      .where(and(eq(cacheNodes.id, id), inArray(cacheNodes.state, [...CACHE_NODE_EDITABLE_STATES]))).returning();
    if (!row) return c.json({ error: DISABLED_NODE_ERROR }, 409);
    await audit(c, 'cache_node.capacity_raised', {
      sync: true, resourceType: 'cache_node', resourceId: id,
      metadata: {
        from_bytes: current.capacityBytes,
        to_bytes: body.capacity_bytes,
        ceiling_bytes: ceilingBytes,
        ceiling_basis: ceiling.basis,
      },
    });
    const view = nodeView(row);
    // An agent that predates capacity adoption never reports node_capacity_bytes,
    // so the row is now ahead of the node. The raise is still correct and still
    // audited — it simply takes effect when the agent is updated.
    if (typeof metadata.node_capacity_bytes !== 'number') {
      return c.json({
        ...view,
        note: 'node agent predates dynamic capacity; the raise takes effect after the agent is updated',
      });
    }
    return c.json(view);
  })

  // Disable is credential revocation, not only a UI flag. In one database
  // revocation and state transition commit atomically; on a regional control
  // plane the revocation commits first, in the home database (inGlobalHalf).
  // Cache entries are evicted afterwards.
  .post('/cache-nodes/:id/disable', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.update(cacheNodes).set({ state: 'disabled', weight: 1, updatedAt: new Date() })
        .where(eq(cacheNodes.id, id)).returning({ id: cacheNodes.id });
      if (!node) return null;
      // The credential half, in the database that owns it (and every other
      // control-plane process evicts these too, authInvalidation.ts).
      return inGlobalHalf(tx, (g) => revokeCacheNodeKeys(g, id));
    });
    if (!outcome) return c.json({ error: 'cache node not found' }, 404);
    for (const prefix of outcome) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'cache_node.disabled', { sync: true, resourceType: 'cache_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.length } });
    return c.json({ ok: true, id, state: 'disabled', revoked_api_keys: outcome.length });
  })

  .delete('/cache-nodes/:id', async (c) => {
    const denied = requireAdmin(c); if (denied) return denied;
    const id = c.req.param('id');
    const outcome = await db.transaction(async (tx) => {
      const [node] = await tx.delete(cacheNodes).where(eq(cacheNodes.id, id)).returning({ id: cacheNodes.id });
      if (!node) return null;
      await tx.delete(cacheNodeBootstrapTokens).where(eq(cacheNodeBootstrapTokens.nodeId, id));
      return inGlobalHalf(tx, (g) => revokeCacheNodeKeys(g, id));
    });
    if (!outcome) return c.json({ error: 'cache node not found' }, 404);
    for (const prefix of outcome) evict(authCacheKey.apiKey(prefix));
    await audit(c, 'cache_node.deleted', { sync: true, resourceType: 'cache_node', resourceId: id,
      metadata: { revoked_api_keys: outcome.length } });
    return c.json({ ok: true, id, revoked_api_keys: outcome.length });
  });

const RegisterBody = z.object({
  agent_version: z.string().trim().min(1).max(120),
  endpoint: z.string().trim().min(1).max(512),
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA,
  storage_kind: z.enum(['hdd', 'sata-ssd', 'nvme', 'network']).optional(),
  filesystem: z.string().trim().max(64).optional(),
  // How this node's storage was prepared, which decides what a later capacity
  // RAISE may be measured against (see the capacity route). Optional: an
  // unmanaged install, or an installer that predates the field, reports
  // nothing and keeps the conservative 70%-of-free ceiling.
  storage_mode: z.enum(['device', 'directory']).optional(),
  // SHA-256 of the node's self-signed cert's SubjectPublicKeyInfo, hex-
  // encoded (lowercase, 64 chars). Optional so legacy/pre-TLS agents keep
  // registering; the host side (cacheTopology's per-endpoint `pin`) rejects
  // any endpoint with a missing, empty or malformed pin at parse time rather
  // than falling open to unverified TLS — the enforcement lives there, not
  // here. The CP's only job is to store exactly what was reported.
  spki_pin_sha256: z.string().trim().regex(/^[0-9a-f]{64}$/i).optional(),
}).strict();

// This renders in a @ts-nocheck admin app — don't trust it to be defensive.
// Strict object, tight length caps, and hard caps on array length so one
// malformed inventory POST cannot balloon a jsonb column or the admin panel.
const InventoryDeviceSchema = z.object({
  name: z.string().trim().min(1).max(256),
  // Deliberately allowed to be empty. A disk with no /dev/disk/by-id symlink
  // (virtio without a serial, some RAID logical volumes) reports '' here, and
  // requiring a value would 400 the WHOLE inventory over one unaddressable
  // device — the box would sit at awaiting_inventory forever with nothing in
  // the panel to explain why. It is reported so the panel can render it
  // blocked as "no stable serial"; it can never be selected, because a plan's
  // device_by_id must match DEVICE_BY_ID_RE and '' cannot.
  by_id: z.string().trim().max(256),
  serial: z.string().trim().max(256).optional(),
  wwn: z.string().trim().max(256).optional(),
  model: z.string().trim().max(256).optional(),
  size_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  rotational: z.boolean().optional(),
  fstype: z.string().trim().max(256).optional(),
  // The filesystem's label, when it has one. Optional so an installer that
  // predates the field still validates; without it every signature reads as
  // foreign, which is the safe direction to be wrong in.
  fs_label: z.string().trim().max(256).optional(),
  partition_table: z.string().trim().max(256).optional(),
  mounted_at: z.string().trim().max(256).optional(),
  holders: z.array(z.string().trim().max(256)).max(32).optional(),
  removable: z.boolean().optional(),
  is_os_disk: z.boolean().optional(),
  // 'md' for a Linux RAID array the operator assembled, 'disk' for a physical
  // disk. Absent from an installer that predates md targets, and read as
  // 'disk' — which is what every device it can report is.
  kind: z.enum(['disk', 'md']).optional(),
  // True when udev named the array /dev/md/<host>:<name> — the colon form is
  // how mdadm reports that the array's recorded homehost is some other box.
  // Such an array does not auto-assemble after a rename or a reimage, which
  // for a node sized to a whole filesystem means coming back to a bare
  // directory on the root disk. Verified here, never repaired.
  foreign_homehost: z.boolean().optional(),
  // What an array is made of: each member's kernel name, the physical disk it
  // sits on, and that disk's serial. Empty for a whole disk. This is what
  // makes an md fingerprint STRONGER than a disk one — it pins the physical
  // hardware under the array, not just the array's own UUID.
  members: z.array(z.object({
    name: z.string().trim().max(256),
    parent_disk: z.string().trim().max(256),
    parent_serial: z.string().trim().max(256),
    // For the human approving the erase, not for identity: an admin told only
    // "nvme0n1p2" cannot check that against the disks in front of them.
    parent_model: z.string().trim().max(256).optional(),
    size_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4).optional(),
    // The canonical id the box chose for this member — see deviceMemberIds.
    id: z.string().trim().max(256).optional(),
  }).strict()).max(32).optional(),
}).strict();

const InventoryAddressSchema = z.object({
  iface: z.string().trim().min(1).max(256),
  address: z.string().trim().min(1).max(256),
  family: z.enum(['inet', 'inet6']),
  private: z.boolean().optional(),
}).strict();

// The "use existing storage" path (contract addendum): real mounted
// filesystems the box reported, so a directory-mode plan can be checked
// against actual free space instead of trusting whatever the admin panel
// typed. Optional on InventoryBody so an older installer that predates this
// field still validates — it just can't offer directory mode until it
// upgrades.
const InventoryFilesystemSchema = z.object({
  mount: z.string().trim().min(1).max(256),
  fstype: z.string().trim().max(256),
  size_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  avail_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES * 4),
  is_root: z.boolean(),
  read_only: z.boolean(),
}).strict();

const InventoryBody = z.object({
  agent_version: z.string().trim().min(1).max(120),
  os: z.string().trim().max(256),
  kernel: z.string().trim().max(256),
  ram_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  devices: z.array(InventoryDeviceSchema).max(64),
  addresses: z.array(InventoryAddressSchema).max(32),
  filesystems: z.array(InventoryFilesystemSchema).max(32).optional(),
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

const HeartbeatBody = z.object({
  // Go runtime pressure (cache-agent runtimestats.go). gc_cpu_fraction is the
  // share of the node's CPU spent in GC since its previous beat, absent when no
  // GC cycle finished in between. A node pinned at its GOMEMLIMIT reports
  // healthy on every other field while spending its cores in GC.
  gc_cpu_fraction: z.number().min(0).max(1).optional(),
  heap_live_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  go_memory_limit_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  used_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES),
  object_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  hit_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  miss_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  eviction_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  error_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // Write-path counters. All optional: a node that predates them keeps
  // heartbeating normally, and the schema is non-strict either way.
  // rejected_count is the umbrella every refusal bumps; the three beside it say
  // which refusal it was. client_abort_count is traffic the caller walked away
  // from — neither a refusal nor a node fault.
  rejected_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  put_rejected_slots_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  put_rejected_verify_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  put_rejected_capacity_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // The subset of capacity refusals that were the filesystem's floor, not the
  // node's own budget. Counted inside put_rejected_capacity_count as well, so
  // this is a narrowing, never a reassignment.
  put_rejected_floor_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  client_abort_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  filesystem_available_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // The SIZE of the filesystem holding the cache, not its free space. On a
  // node that owns its whole filesystem (a device the installer formatted for
  // the cache) this is the real ceiling a raise can be measured against; free
  // space is not, because the cache's own bytes are not free and 70% of a disk
  // the cache already owns is an arbitrary haircut. Optional, so
  // an agent that predates it keeps heartbeating and keeps the old ceiling.
  filesystem_total_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  physical_reserved_bytes: z.number().int().nonnegative().max(CACHE_NODE_MAX_CAPACITY_BYTES).optional(),
  // Inode counters, which bytes say nothing about: a cache of small objects
  // exhausts a filesystem's inodes long before its blocks. 0 means the
  // filesystem does not account inodes (btrfs and most network filesystems) or
  // could not be read — "unknown", never "none left". min_free_bytes is the
  // free-space floor the node will not spend, so a capacity ceiling can be
  // computed against bytes the store can actually reach.
  filesystem_free_inodes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  filesystem_total_inodes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  min_free_bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  // Non-empty ('inodes') when the node lowered its own object-index limit
  // because the filesystem could not hold one file per configured entry. The
  // node is healthy and serving; it is simply smaller than it was asked to be.
  index_limited_by: z.string().trim().max(64).optional(),
  // A node-side refusal to serve that no control-plane serve_data can lift —
  // today, a byte budget larger than the filesystem holding it. The node keeps
  // heartbeating with it set on purpose: refusing AND going quiet is
  // indistinguishable from having died.
  serve_refusal: z.string().max(500).optional(),
  // Wall seconds the cold index scan took, which is what a deploy's readiness
  // wait has to be set from once a node holds millions of files.
  startup_scan_seconds: z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  disk_healthy: z.boolean().optional(),
  last_disk_error: z.string().max(500).optional(),
  // The filesystem a whole-filesystem node re-proves it still owns. Sent
  // UNCONDITIONALLY by an agent whose guard is armed, not only when the guard
  // fails — see cacheNodeStorageGuardIssue: without it, "guard passing" and
  // "guard was never armed" are the same heartbeat.
  storage_guard_mount: z.string().trim().max(4096).optional(),
  // Why a node that owns its whole filesystem has stopped serving from it.
  // The agent re-proves the claim at startup and on every heartbeat — the one
  // place "what did the OS mount at boot" can be answered by looking rather
  // than predicted — and reports the reason here so a node going dark reads as
  // a sentence an operator can act on instead of a silent absence. Recorded on
  // the row and folded into the depool decision below.
  storage_guard_error: z.string().max(500).optional(),
  agent_version: z.string().trim().min(1).max(120).optional(),
  // The capacity the node is EFFECTIVELY running at, which is not necessarily
  // the registry row: a raise takes effect on the node only once it has been
  // adopted from a heartbeat response. Retained as metadata.node_capacity_bytes
  // so that convergence is observable instead of assumed. Optional, so an
  // agent that predates capacity adoption keeps heartbeating unchanged.
  capacity_bytes: CACHE_NODE_CAPACITY_SCHEMA.optional(),
  // What the store holds (cacheNodeInsight.ts), on one beat every few
  // minutes. Validated there; a malformed one is dropped, never the beat.
  insight: z.unknown().optional(),
});

export const cacheNodesInternalRoute = new Hono<{ Variables: { auth: AuthCtx } }>()
  .post('/register', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    let body: z.infer<typeof RegisterBody>;
    try { body = RegisterBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let attestedEndpoint: string;
    try { attestedEndpoint = normalizeCacheEndpoint(body.endpoint); }
    catch (e: any) { return c.json({ error: e.message }, 400); }

    // Resolve the verifier before claiming the ctok or minting a node key. In
    // production cacheGrantPublicKey() returns null when the stable signing
    // seed is absent, and throws when it is malformed. Both cases fail closed
    // while leaving the one-time credential unused so enrollment can be
    // retried after configuration is repaired.
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }

    const nodeKeyId = `key_${ulid()}`;
    const pub = b32(8).toLowerCase();
    const plaintext = `pt_live_${pub}_${b32(32).toLowerCase()}`;
    const prefix = `pt_live_${pub}`;
    const orgId = await getAdminOrgId();
    try {
      const outcome = await db.transaction(async (tx) => {
        // Inspect the immutable enrollment claim before consuming it. The
        // subsequent UPDATE repeats the approved endpoint/capacity predicates,
        // so two CP replicas cannot race a changed plan into the registry.
        const [configured] = await tx.select({
          endpoint: cacheNodeBootstrapTokens.endpoint,
          capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
        }).from(cacheNodeBootstrapTokens).where(and(
          eq(cacheNodeBootstrapTokens.id, tokenId),
          eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
          isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, new Date()),
        )).limit(1);
        if (!configured) return { kind: 'unavailable' as const };
        // Discovery-mode tokens have no topology until an admin approves a
        // plan (POST .../plan). Registering before that happened is a
        // distinct, clearer failure than the topology-mismatch case below —
        // without this branch it falls into that check and reports
        // `expected_endpoint: null`, which reads like a CP bug rather than
        // "wait for an admin to pick a disk".
        if (configured.endpoint === null || configured.capacityBytes === null) {
          return { kind: 'plan-not-approved' as const };
        }
        // The approval is a ceiling, not a promise that ext4 can reproduce an
        // exact raw-device byte count. mkfs necessarily spends a little on
        // metadata and an md device has its own data offset; demanding exact
        // equality turns the panel's normal "whole device" default into a
        // one-time-token-consuming 409 after the array has already been
        // formatted. The box may only report less than the approved ceiling,
        // never more.
        if (configured.endpoint !== attestedEndpoint || body.capacity_bytes > configured.capacityBytes) {
          return {
            kind: 'topology-mismatch' as const,
            expectedEndpoint: configured.endpoint,
            expectedCapacityBytes: configured.capacityBytes,
          };
        }
        const [claim] = await tx.update(cacheNodeBootstrapTokens).set({
          usedAt: new Date(), usedByCacheNodeId: auth.cacheNodeId!,
        }).where(and(
          eq(cacheNodeBootstrapTokens.id, tokenId),
          eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
          eq(cacheNodeBootstrapTokens.endpoint, attestedEndpoint),
          eq(cacheNodeBootstrapTokens.capacityBytes, configured.capacityBytes),
          isNull(cacheNodeBootstrapTokens.usedAt),
          gt(cacheNodeBootstrapTokens.expiresAt, new Date()),
        )).returning();
        if (!claim) return { kind: 'unavailable' as const };
        const metadata = {
          ...(body.storage_kind ? { storage_kind: body.storage_kind } : {}),
          ...(body.filesystem ? { filesystem: body.filesystem } : {}),
          ...(body.storage_mode ? { storage_mode: body.storage_mode } : {}),
          ...(body.capacity_bytes !== configured.capacityBytes
            ? { approved_capacity_bytes: configured.capacityBytes }
            : {}),
          // Consumed by cacheTopology.ts to fill the per-endpoint `pin` the
          // heartbeat ships in regionalCacheConfig — the host side rejects
          // an endpoint with no pin at parse rather than trusting unverified
          // TLS. Lowercased so a case-varying agent can't fork the pin into
          // two "different" values across re-registrations of the same node.
          ...(body.spki_pin_sha256 ? { spkiPin: body.spki_pin_sha256.toLowerCase() } : {}),
        };
        // Plan approval deliberately lets a replacement claim a DISABLED
        // node's endpoint (see the endpointOwner probe) — but the endpoint
        // carries a unique index, so the predecessor's row would turn that
        // approval into a 23505 right here, at the END of the install, with
        // the disk already formatted. That is precisely the failure the
        // approval-time probes exist to prevent, so the terminal row goes
        // now. Scoped to state='disabled' and a DIFFERENT id: a live owner
        // never reaches this point, and the same-id case is the ordinary
        // re-enrollment the upsert below already handles in place. Any key
        // still attached is revoked defensively — /disable already did it
        // atomically, this just refuses to leave one behind.
        const [superseded] = await tx.delete(cacheNodes).where(and(
          eq(cacheNodes.endpoint, attestedEndpoint),
          ne(cacheNodes.id, claim.nodeId),
          eq(cacheNodes.state, 'disabled'),
        )).returning({ id: cacheNodes.id });
        // claim.endpoint/capacityBytes are typed nullable at the table level
        // (discovery-mode tokens start that way), but the UPDATE above only
        // ever matches a row via `eq(endpoint, attestedEndpoint)` — a string
        // — so any row it returns is structurally guaranteed non-null here.
        const [node] = await tx.insert(cacheNodes).values({
          id: claim.nodeId, label: claim.label, region: claim.region, endpoint: claim.endpoint!,
          ...cacheNodeEnrollmentReadiness(),
          capacityBytes: body.capacity_bytes, usedBytes: 0, weight: claim.weight,
          agentVersion: body.agent_version, metadata,
        }).onConflictDoUpdate({
          target: cacheNodes.id,
          set: {
            label: claim.label, region: claim.region, endpoint: claim.endpoint!,
            ...cacheNodeEnrollmentReadiness(),
            capacityBytes: body.capacity_bytes, usedBytes: 0, weight: claim.weight,
            agentVersion: body.agent_version, metadata, updatedAt: new Date(),
          },
        }).returning();
        // The credential half: the superseded node's keys revoked and this
        // node's key minted, in the database that owns api_keys (inGlobalHalf,
        // db/global.ts). On a regional control plane it commits there before
        // the claim and the node row commit here. If this half fails, nothing
        // is claimed and the box can retry with the same ctok. If the regional
        // commit fails after it, what is left is a revoked key of a node an
        // admin already disabled, and a minted key whose plaintext was never
        // returned to anyone — unusable, and the unclaimed ctok still mints a
        // fresh one on retry.
        const supersededKeys = await inGlobalHalf(tx, async (g) => {
          await g.insert(apiKeys).values({
            id: nodeKeyId, orgId, userId: null, prefix, hash: await sha256Hex(plaintext),
            scopes: ['cache:*'], name: `cache:${claim.nodeId}`, cacheNodeId: claim.nodeId,
          });
          return superseded ? revokeCacheNodeKeys(g, superseded.id) : [];
        });
        return { kind: 'registered' as const, node, supersededNodeId: superseded?.id ?? null, supersededKeys };
      });
      if (outcome.kind === 'unavailable') return c.json({ error: 'enrollment token was already used or expired' }, 409);
      if (outcome.kind === 'plan-not-approved') {
        return c.json({
          error: 'enrollment plan not yet approved',
          detail: 'an admin must choose a disk and endpoint for this token in the admin panel before the box can register',
        }, 409);
      }
      if (outcome.kind === 'topology-mismatch') {
        return c.json({
          error: 'cache node topology does not match enrollment token',
          detail: 'the installer listener endpoint must match the bootstrap token and reported capacity cannot exceed its approved ceiling; mint a replacement token if the intended topology changed',
          expected_endpoint: outcome.expectedEndpoint,
          expected_capacity_bytes: outcome.expectedCapacityBytes,
        }, 409);
      }
      const registered = outcome.node;
      // Same post-commit eviction the disable/delete routes do: the auth
      // cache is keyed by prefix and would otherwise keep answering for a
      // credential this transaction just revoked.
      for (const prefix of outcome.supersededKeys) evict(authCacheKey.apiKey(prefix));
      await audit(c, 'cache_node.registered', { sync: true, resourceType: 'cache_node', resourceId: registered.id,
        metadata: {
          region: registered.region, endpoint: registered.endpoint, capacity_bytes: registered.capacityBytes,
          ...(outcome.supersededNodeId ? { supersedes: outcome.supersededNodeId } : {}),
        } });
      // A SECOND event, filed under the retired node's OWN id. The row is
      // gone, so this is the last thing that will ever mention it: without
      // it, querying the superseded id shows cache_node.disabled and then
      // silence, and nothing in the log explains where the record went. The
      // registered event above records the same link from the claiming side;
      // an audit trail has to answer the question from either end.
      if (outcome.supersededNodeId) {
        await audit(c, 'cache_node.superseded', {
          sync: true, resourceType: 'cache_node', resourceId: outcome.supersededNodeId,
          metadata: {
            endpoint: registered.endpoint,
            superseded_by: registered.id,
            revoked_api_keys: outcome.supersededKeys.length,
          },
        });
      }
      return c.json({
        node: nodeView(registered),
        control_plane_api_key_returned_once: plaintext,
        credential_use: 'CP registration and heartbeat only; never expose this key on the cache data endpoint or copy it to compute hosts',
        ...grantIdentity,
      }, 201);
    } catch (e: any) {
      if (String(e?.code) === '23505') return c.json({ error: 'cache endpoint or node credential already registered' }, 409);
      throw e;
    }
  })

  // Disk/NIC inventory the installer probes read-only right after the token
  // is pasted. Authenticated by the SAME ctok used for /register — it does
  // NOT consume the token, so the box can re-post (retry, or re-probe after
  // swapping a disk) any number of times before an admin approves a plan.
  .post('/enrollment/inventory', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    let body: z.infer<typeof InventoryBody>;
    try { body = InventoryBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    // Unspoofable TCP peer, stamped by Bun.serve at the request entry — see
    // rateLimit.ts. The admin panel shows this next to the reported NICs; a
    // forged inventory body is an admin-steering channel and this is the one
    // part of it the box cannot lie about. A node that reaches the CP directly
    // over the private network is shown as that peer, never as a forwarded
    // header it could set; through our same-host proxy (loopback) clientIp
    // resolves the hop the proxy saw.
    const peer = c.req.raw.headers.get('x-pt-peer-ip') ?? '';
    const sourceIp = peer && isInternalIp(peer) && !isLoopbackIp(peer) ? peer : clientIp(c.req.raw.headers);
    const now = new Date();
    const [row] = await db.update(cacheNodeBootstrapTokens).set({
      inventory: body,
      inventoryReportedAt: now,
      inventorySourceIp: sourceIp,
      // A re-post voids any plan an admin already approved: the plan is
      // pinned to a fingerprint (by-id/serial/wwn/size/model) taken from the
      // PREVIOUS inventory, and applying it against different hardware is
      // exactly the class of bug the disk-preparation guards exist to make
      // impossible. Forcing a fresh approval is cheap; a silently stale plan
      // is not.
      plan: null, planApprovedAt: null, planApprovedBy: null,
      // Everything describing the PREVIOUS attempt's progress is stale for
      // the same reason the plan is — the box is starting over. Leaving them
      // behind is not cosmetic: a re-paste after a phase-2 failure would show
      // `awaiting_plan` next to "generating tls key · san …", which an admin
      // reads as "mid-install, don't touch it", and pendingEnrollmentState
      // lets installFailed win over every other stage, so a single reported
      // failure would pin the panel at `failed` forever while the box polls
      // happily for a disk choice.
      installStage: null, installStageAt: null, installFailed: false,
    }).where(and(
      eq(cacheNodeBootstrapTokens.id, tokenId),
      eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
      isNull(cacheNodeBootstrapTokens.usedAt),
      gt(cacheNodeBootstrapTokens.expiresAt, now),
    )).returning({ nodeId: cacheNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    await audit(c, 'cache_node.enrollment_inventory_reported', {
      sync: true, resourceType: 'cache_node', resourceId: row.nodeId,
      metadata: { token_id: tokenId, device_count: body.devices.length, address_count: body.addresses.length, source_ip: sourceIp },
    });
    return c.json({ ok: true });
  })

  // Polled by the box's oneshot while it waits for an admin to pick a disk.
  // NEVER any secret in this response: it is reachable, repeatedly, by a
  // bearer that lives on disk on an unattended box before that box has even
  // finished being provisioned.
  .get('/enrollment/plan', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    const [row] = await db.select({
      nodeId: cacheNodeBootstrapTokens.nodeId,
      region: cacheNodeBootstrapTokens.region,
      endpoint: cacheNodeBootstrapTokens.endpoint,
      capacityBytes: cacheNodeBootstrapTokens.capacityBytes,
      plan: cacheNodeBootstrapTokens.plan,
      expiresAt: cacheNodeBootstrapTokens.expiresAt,
      usedAt: cacheNodeBootstrapTokens.usedAt,
    }).from(cacheNodeBootstrapTokens).where(and(
      eq(cacheNodeBootstrapTokens.id, tokenId),
      eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
    )).limit(1);
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
      return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    }
    if (!row.plan || row.endpoint === null || row.capacityBytes === null) {
      return c.json({ status: 'awaiting_plan' as const });
    }
    return c.json({
      status: 'approved' as const,
      plan: row.plan,
      endpoint: row.endpoint,
      capacity_bytes: row.capacityBytes,
      node_id: row.nodeId,
      region: row.region,
      expires_at: row.expiresAt.toISOString(),
    });
  })

  // High-frequency machine channel — see the EXEMPT entry in
  // audit-coverage.test.ts, same reasoning as the heartbeat exemption.
  .post('/enrollment/stage', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    let body: z.infer<typeof StageBody>;
    try { body = StageBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    const [row] = await db.update(cacheNodeBootstrapTokens).set({
      installStage: body.detail ? `${body.stage}: ${body.detail}` : body.stage,
      installStageAt: new Date(),
      ...(body.failed ? { installFailed: true } : {}),
    }).where(and(
      eq(cacheNodeBootstrapTokens.id, tokenId),
      eq(cacheNodeBootstrapTokens.nodeId, auth.cacheNodeId!),
      isNull(cacheNodeBootstrapTokens.usedAt),
    )).returning({ nodeId: cacheNodeBootstrapTokens.nodeId });
    if (!row) return c.json({ error: 'enrollment token was already used or has expired' }, 409);
    return c.json({ ok: true });
  })

  // The pre-built cache-agent binary, ctok-gated so it's never a public
  // download. 503s exactly like /install/source.tar.gz when dist/cache-agent
  // is missing — the mint route already refuses to hand out a token in that
  // state, but a long-lived discovery token could still outlive a CP that
  // temporarily lost its dist/ directory (redeploy mid-window), so this path
  // re-checks rather than trusting the mint-time gate.
  .get('/enrollment/agent-binary', async (c) => {
    const auth = c.get('auth');
    const tokenId = auth?.role === 'cache' && auth.apiKeyId?.startsWith('bootstrap-cache:')
      ? auth.apiKeyId.slice('bootstrap-cache:'.length) : null;
    if (!tokenId || !auth.cacheNodeId) return c.json({ error: 'one-time cache enrollment credential required' }, 403);
    const binPath = cacheAgentBinaryPath();
    const file = Bun.file(binPath);
    if (!(await file.exists())) {
      return c.json({ error: 'cache-agent binary not ready: dist/cache-agent missing on CP' }, 503);
    }
    const sha256 = await agentBinarySha256(binPath, file.lastModified);
    return new Response(file, {
      headers: {
        'content-type': 'application/octet-stream',
        'x-platinum-agent-sha256': sha256,
      },
    });
  })

  .post('/:id/heartbeat', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (auth?.role !== 'cache' || !auth.cacheNodeId || auth.cacheNodeId !== id || auth.apiKeyId?.startsWith('bootstrap-cache:')) {
      return c.json({ error: 'cache credential not authorized for this node' }, 403);
    }
    let body: z.infer<typeof HeartbeatBody>;
    try { body = HeartbeatBody.parse(await c.req.json()); }
    catch (e: any) { return c.json({ error: 'invalid request', detail: e?.issues ?? String(e) }, 400); }
    let grantIdentity: ReturnType<typeof cacheGrantEnrollmentIdentity>;
    try { grantIdentity = cacheGrantEnrollmentIdentity(); }
    catch { grantIdentity = null; }
    if (!grantIdentity) {
      return c.json({ error: 'cache data-plane grant signer is unavailable' }, 503);
    }
    const [current] = await db.select({ capacityBytes: cacheNodes.capacityBytes, metadata: cacheNodes.metadata })
      .from(cacheNodes).where(eq(cacheNodes.id, id)).limit(1);
    if (!current) return c.json({ error: 'cache node is not registered' }, 404);
    if (body.used_bytes > current.capacityBytes) {
      return c.json({ error: 'used_bytes cannot exceed the node capacity_bytes' }, 400);
    }
    // Derive the effective guard result before folding this beat into topology
    // hysteresis. A device-mode node with a missing armed guard is refusing
    // locally too; otherwise hosts would keep receiving its endpoint.
    const guardIssue = cacheNodeStorageGuardIssue(
      (current.metadata ?? {}) as Record<string, unknown>,
      { storage_guard_mount: body.storage_guard_mount, storage_guard_error: body.storage_guard_error },
    );
    const metadata = {
      ...(body.object_count !== undefined ? { object_count: body.object_count } : {}),
      ...(body.hit_count !== undefined ? { hit_count: body.hit_count } : {}),
      ...(body.miss_count !== undefined ? { miss_count: body.miss_count } : {}),
      ...(body.eviction_count !== undefined ? { eviction_count: body.eviction_count } : {}),
      ...(body.error_count !== undefined ? { error_count: body.error_count } : {}),
      ...(body.rejected_count !== undefined ? { rejected_count: body.rejected_count } : {}),
      ...(body.put_rejected_slots_count !== undefined ? { put_rejected_slots_count: body.put_rejected_slots_count } : {}),
      ...(body.put_rejected_verify_count !== undefined ? { put_rejected_verify_count: body.put_rejected_verify_count } : {}),
      ...(body.put_rejected_capacity_count !== undefined ? { put_rejected_capacity_count: body.put_rejected_capacity_count } : {}),
      ...(body.put_rejected_floor_count !== undefined ? { put_rejected_floor_count: body.put_rejected_floor_count } : {}),
      ...(body.client_abort_count !== undefined ? { client_abort_count: body.client_abort_count } : {}),
      ...(body.filesystem_available_bytes !== undefined ? { filesystem_available_bytes: body.filesystem_available_bytes } : {}),
      ...(body.filesystem_free_inodes !== undefined ? { filesystem_free_inodes: body.filesystem_free_inodes } : {}),
      ...(body.filesystem_total_inodes !== undefined ? { filesystem_total_inodes: body.filesystem_total_inodes } : {}),
      ...(body.min_free_bytes !== undefined ? { min_free_bytes: body.min_free_bytes } : {}),
      ...(body.index_limited_by !== undefined ? { index_limited_by: body.index_limited_by } : {}),
      ...(body.serve_refusal !== undefined ? { serve_refusal: body.serve_refusal } : {}),
      // The depool decision. Folded in here, on the beat that produced it, so
      // the counters and the flag can never disagree with the fault fields
      // beside them.
      ...cacheNodeDepoolDecision(current.metadata as Record<string, unknown> | null, {
        diskHealthy: body.disk_healthy,
        storageGuardError: guardIssue,
        serveRefusal: body.serve_refusal,
      }),
      ...(body.startup_scan_seconds !== undefined ? { startup_scan_seconds: body.startup_scan_seconds } : {}),
      ...(body.filesystem_total_bytes !== undefined ? { filesystem_total_bytes: body.filesystem_total_bytes } : {}),
      ...(body.physical_reserved_bytes !== undefined ? { physical_reserved_bytes: body.physical_reserved_bytes } : {}),
      ...(body.disk_healthy !== undefined ? { disk_healthy: body.disk_healthy } : {}),
      ...(body.last_disk_error !== undefined ? { last_disk_error: body.last_disk_error } : {}),
      // Both cleared explicitly when the node stops reporting them: metadata is
      // merged with `||`, so an omitted key would leave a stale reason — or a
      // stale armed-ness — on the row long after the array came back.
      storage_guard_mount: body.storage_guard_mount ?? null,
      storage_guard_error: guardIssue,
      ...(body.capacity_bytes !== undefined ? { node_capacity_bytes: body.capacity_bytes } : {}),
      // Cleared when absent: a beat with no finished GC cycle must not leave an
      // old reading on the row for the GC watch to keep paging on.
      gc_cpu_fraction: body.gc_cpu_fraction ?? null,
      ...(body.heap_live_bytes !== undefined ? { heap_live_bytes: body.heap_live_bytes } : {}),
      ...(body.go_memory_limit_bytes !== undefined ? { go_memory_limit_bytes: body.go_memory_limit_bytes } : {}),
    };
    const [row] = await db.update(cacheNodes).set({
      usedBytes: body.used_bytes,
      lastHeartbeat: new Date(),
      ...(body.agent_version ? { agentVersion: body.agent_version } : {}),
      metadata: sql`${cacheNodes.metadata} || ${JSON.stringify(metadata)}::jsonb`,
      updatedAt: new Date(),
    }).where(eq(cacheNodes.id, id)).returning();
    if (!row) return c.json({ error: 'cache node is not registered' }, 404);
    if (body.insight !== undefined) {
      await ingestCacheNodeInsight(id, body.insight)
        .catch((e: unknown) => console.warn(`[cache-insight] ingest failed for node ${id}: ${e instanceof Error ? e.message : 'unknown error'}`));
    }
    return c.json({
      ok: true,
      node: nodeView(row),
      serve_data: guardIssue === null && cacheNodeShouldServeData(row.state),
      ...(guardIssue === null ? {} : { storage_guard_error: guardIssue }),
      // The node's capacity propagation channel. An agent that predates it
      // ignores the field; a new agent adopts it under a monotonic max and a
      // clamp to its own physical disk.
      capacity_bytes: row.capacityBytes,
      grant_keyring: {
        purpose: grantIdentity.data_plane_grant_purpose,
        active_kid: grantIdentity.data_plane_grant_active_kid,
        keys: grantIdentity.data_plane_grant_public_keys,
      },
      // The region's ring as hosts see it, with a short grant bound to this
      // node's id, so the node can hand chunks it no longer owns to the ones
      // that do and re-copy what a lost node held. An agent that predates it
      // ignores both fields.
      peers: await regionalCacheConfigForHost(id, row.region).catch(() => null),
      self_endpoint: row.endpoint,
    });
  })
  // The CAS sweep's live chunk list (cacheLiveset.ts), streamed from the
  // bucket: nodes hold no S3 credentials. `have` is the built_at the node
  // already applied; an unchanged list is a 304 with no body.
  .get('/:id/liveset', async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id');
    if (auth?.role !== 'cache' || !auth.cacheNodeId || auth.cacheNodeId !== id || auth.apiKeyId?.startsWith('bootstrap-cache:')) {
      return c.json({ error: 'cache credential not authorized for this node' }, 403);
    }
    const cfg = s3Cfg();
    if (!cfg) return c.json({ error: 'no liveset: S3 is not configured' }, 404);
    const client = makeClient(cfg);
    const header = await storedLivesetHeader(client, cfg);
    if (!header) return c.json({ error: 'no liveset published yet' }, 404);
    const have = Number(c.req.query('have') ?? '0');
    if (Number.isFinite(have) && have >= header.builtAtSec) return c.body(null, 304);
    return new Response(client.file(livesetKey(cfg)).stream(), {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'cache-control': 'no-store',
        'x-liveset-built-at': String(header.builtAtSec),
        'x-liveset-count': String(header.count),
      },
    });
  });
