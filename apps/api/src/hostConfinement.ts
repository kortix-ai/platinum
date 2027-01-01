// Host-credential confinement — the positive allowlist of everything a
// data-plane machine credential may reach.
//
// Two credentials carry role 'host' (see auth.ts): a `host:*`-scoped
// `pt_live_` key (lives at /var/lib/platinum/host-api-key on every sandbox
// host) and a single-use `htok_` bootstrap token. Both are machine
// credentials sitting on hardware that runs untrusted guest code, so both
// must be treated as one guest→host escape away from an attacker.
//
// Why an allowlist on top of the 'host' role, when role 'host' already fails
// every `role === 'admin'` gate: several gates in this codebase are written
// to bypass on a FALSY/absent value rather than on a positive grant —
// `terminalScopeAllowed` (scopes.ts) and the compat dispatcher both treat a
// non-array `scopes` as "unscoped ⇒ full access". A future gate written in
// that shape would silently re-admit host keys. This list is the invariant
// that does not depend on any other gate being written correctly: anything
// not named here is refused, so a new route is closed to hosts on the day it
// is merged, not on the day someone remembers to gate it.
//
// The list is exhaustive against the host-agent as of this commit: every
// host→CP call is a POST under /internal/ (hosts/host-agent/cmd/host-agent,
// via postJSON/postJSONTimeout, plus one raw request for the vsock cert),
// except the volume head long-poll and metadata fallback, which are GETs. If you add a host→CP call, add it
// here in the same PR or the agent will 403 in production.

// A pattern segment starting with ':' matches exactly one non-empty path
// segment. Everything else must match literally.
type Route = { method: string; segments: string[] };

const ALLOWED: Route[] = [
  // Registration + one-time trust bootstrap.
  'POST /internal/hosts/register',
  'POST /internal/hosts/:hostId/vsock-cert',
  // Steady-state agent loop.
  'POST /internal/hosts/:hostId/state',
  'POST /internal/hosts/:hostId/heartbeat',
  'POST /internal/hosts/:hostId/commands/poll',
  'POST /internal/hosts/:hostId/commands/ack',
  'POST /internal/hosts/:hostId/commands/complete',
  // A restarted agent gives back its predecessor's unfinished claims (command_recover.go).
  'POST /internal/hosts/:hostId/commands/release-claims',
  // Which stopped sandboxes may drop their local memory image (stopsnap_evict.go).
  'POST /internal/hosts/:hostId/evictable-stop-snaps',
  // Scratch disks (scratch_disk.go): which stopped sandboxes' scratch files
  // this host may evict under disk pressure, and which it evicted.
  'POST /internal/hosts/:hostId/evictable-scratch',
  'POST /internal/hosts/:hostId/scratch/evicted',
  // The host's claimed guest-IP set, for the CP to diff against its own view and
  // clear stale claims (claimedGuestIps.ts, added with #1533). Missing here it
  // 403'd every refresh, so the guest-IP RECONCILIATION half of #1533 never ran
  // in prod and stale claims kept bouncing resumes across hosts (network.go
  // posts it as "/internal/hosts/"+hostID+"/claimed-ips", a concatenated path
  // the hostposts scanner did not catch — see hostConfinement.hostposts.test.ts).
  'POST /internal/hosts/:hostId/claimed-ips',
  // Cumulative per-sandbox egress counters for the egress meter (egressMetering.ts).
  'POST /internal/hosts/:hostId/net-usage',
  // The flow sampler: which sandboxes are runner VMs, and their new destinations (runners/egressFlows.ts).
  'POST /internal/hosts/:hostId/egress-flows',
  // The residential proxy URL for sandboxes on this host (residentialProxy.ts).
  'POST /internal/hosts/:hostId/residential-proxy',
  // Each running cell's celld /state summary, for the admin Workers view (cellStates.ts).
  'POST /internal/hosts/:hostId/cell-state',
  // Template build log streaming.
  'POST /internal/hosts/:hostId/build-logs',
  // The login of the image this host is pulling for an app (apps/imageLogin.ts). Pinned to the caller by hostSelfGuard,
  // and to a build it runs.
  'POST /internal/hosts/:hostId/build-login',
  // Snapshot/CAS bookkeeping for sandboxes this host holds.
  'POST /internal/hosts/:hostId/sandboxes/:sandboxId/snap-refs',
  'POST /internal/hosts/:hostId/sandboxes/:sandboxId/replica-arrived',
  // A create's guest caps, sent after its completion (vol_attach.go
  // volBootCapsAfterComplete) instead of holding the completion for the RPC.
  'POST /internal/hosts/:hostId/sandboxes/:sandboxId/guest-caps',
  // Degradation reports: the host telling the CP that a teardown lost something.
  // Both are best-effort on the host side — a failed report must never turn a
  // completed stop into a failed command — which is exactly why omitting them
  // here is so quiet. The host logs a 403 and carries on, the CP records
  // nothing, and the only symptom is a user asking why their sandbox came back
  // empty. `no-stop-snapshot` shipped without its line and was dead on arrival
  // for that reason; hostConfinement.hostposts.test.ts now derives this set from
  // the host-agent source so the next one cannot be forgotten.
  'POST /internal/hosts/:hostId/sandboxes/:sandboxId/no-stop-snapshot',
  'POST /internal/hosts/:hostId/sandboxes/:sandboxId/prefault-ram-discarded',
  // A hot pause ended with the box stopped (hotPause.ts): the capacity it held is given back.
  'POST /internal/hosts/:hostId/sandboxes/:sandboxId/hot-pause-ended',
  // Org secrets: the host advertises its X25519 sealing identity, then leases
  // sealed credential bundles for the sandboxes it holds. Both are pinned to
  // the caller's own id by hostSelfGuard on top of this allowlist. Omitting
  // either line here is not a soft failure — the global middleware 403s it and
  // the feature is silently dead in production.
  'POST /internal/hosts/:hostId/sealing-key',
  // The host edge's auto-resume: a request for a STOPPED sandbox's preview URL
  // wakes it. The edge authenticates with the host's own key, so this is the
  // one /v1 route a host credential may reach — and the handler admits it only
  // for a sandbox placed on that very host (see /:id/resume). Measured on dev
  // 2026-09-05: without it every auto-resume died after a 30 s poll as a 404.
  'POST /v1/sandboxes/:id/resume',
  // The same edge, polling the sandbox it just woke until state=running and an
  // internal_ip is present (apps/edge routeViaCP). Handler-pinned to the
  // host's own sandboxes; without this the wake was fired and never observed
  // (dev 2026-09-05: resume → 200, VM resumed in 778 ms, edge 404 at 30 s).
  'GET /v1/sandboxes/:id',
  'POST /internal/hosts/:hostId/secrets/lease',
  // Fixed Kortix integration only; the handler rechecks host-self, placement,
  // opt-in org and live listener generation before any outbound request.
  'POST /internal/hosts/:hostId/kortix-relay/:sandboxId/broker',
  'POST /internal/hosts/:hostId/kortix-relay/:sandboxId/relay',
  'POST /internal/hosts/:hostId/kortix-relay/:sandboxId/probe',
  // Restart recovery: the canonical egress policy for the sandboxes this host
  // just recovered from disk. Omitting this line 403s the recovery call, which
  // does NOT fail loudly — the host leaves every recovered sandbox marked
  // unhydrated and every substituting request for it fails closed, forever.
  'POST /internal/hosts/:hostId/egress-policies',
  // Direct tcp ingress (directTcp.ts): the host's EDGE, not the agent, polls the
  // direct tcp exposures of the sandboxes placed on it and reports their
  // activity. Pinned to the caller's own id by hostSelfGuard.
  'POST /internal/hosts/:hostId/tcp-bindings',
  // Direct routing (apps/edge/src/directListener.ts): the host's EDGE asks whether a direct
  // request is admitted, and reports its open direct sockets and what it served. Pinned to the
  // caller's own id by hostSelfGuard; every decision compares the sandbox's host with it.
  'POST /internal/hosts/:hostId/direct-admit',
  'POST /internal/hosts/:hostId/direct-sync',
  'GET /internal/hosts/:hostId/direct-fleet',
  // Its direct listener's certificate: a CSR for the host's own wildcard (directCert.ts).
  'POST /internal/hosts/:hostId/direct-cert',
  // Its control-plane TLS listener's self-signed certificate, pinned for its own previews (edgeTls.ts).
  'POST /internal/hosts/:hostId/edge-tls',
  // The host's runner cache (apps/runner-cache): which runner VM is at a guest
  // address on this host. Pinned to the caller's own id by hostSelfGuard.
  'POST /internal/hosts/:hostId/runner-cache/binding',
  // Its git warm cache: a repository's name and a contents:read token, for a
  // repository whose runner VMs ran on this host. Pinned the same way.
  'POST /internal/hosts/:hostId/runner-cache/git-source',
  // CAS garbage collection: the fleet-wide live chunk-manifest set.
  'POST /internal/gc/chunk-manifests',
  // Volumes v1 (vold and the volume gateway). Each handler additionally pins
  // the caller to the mount it owns or the volume it is the gateway for. The
  // head long-poll is a GET; it is also served as a POST for helpers that only post.
  'POST /internal/hosts/:hostId/vol/intents',
  'POST /internal/hosts/:hostId/vol/intents/:intentId/release',
  'POST /internal/hosts/:hostId/vol/commits',
  'GET /internal/hosts/:hostId/vol/mounts/:mountId/head',
  'POST /internal/hosts/:hostId/vol/mounts/:mountId/head',
  'GET /internal/hosts/:hostId/vol/mounts/:mountId/wait',
  'POST /internal/hosts/:hostId/vol/mounts/:mountId/report',
  'POST /internal/hosts/:hostId/vol/mounts/:mountId/ext4-features',
  // The drive change log: a writer appends its closed-file changes, a reader
  // drains the entries after its cursor (vol/driveLog.ts).
  'POST /internal/hosts/:hostId/vol/mounts/:mountId/log',
  'GET /internal/hosts/:hostId/vol/mounts/:mountId/log',
  'POST /internal/hosts/:hostId/vol/merges/complete',
  // A running merge that makes progress extends its own deadline.
  'POST /internal/hosts/:hostId/vol/merges/:commandId/extend',
  // Fast commits (vol_v >= 2): inline metadata flushed, fast-acked blocks
  // flushed, and the metadata read fallback (a GET).
  'POST /internal/hosts/:hostId/vol/commits/:commitId/meta-flushed',
  // ptxp-v2 P1: the late file index of a commit accepted without one
  // (vol/hostApi.ts hostCommitIndexed).
  'POST /internal/hosts/:hostId/vol/commits/:commitId/index',
  'POST /internal/hosts/:hostId/vol/commits/:commitId/lookup',
  'POST /internal/hosts/:hostId/vol/blocks/flushed',
  // vol_v 17: the flushed, meta-flushed and stored reports above, batched.
  'POST /internal/hosts/:hostId/vol/reports',
  'GET /internal/hosts/:hostId/vol/meta/:kind/:sha',
  // Format 2 (vol/chunks.ts): the chunk catalog a commit claims its new
  // chunks in, and where it stored them.
  'POST /internal/hosts/:hostId/vol/chunks/claim',
  'POST /internal/hosts/:hostId/vol/chunks/stored',
  // Shared volumes (vol/sharedfsAccess.ts): the per-volume credentials this
  // host's clients present to metad. Pinned to the caller by hostSelfGuard.
  'POST /internal/hosts/:hostId/vol/sharedfs/credentials',
].map((spec) => {
  const [method, path] = spec.split(' ');
  return { method, segments: path.split('/').filter(Boolean) };
});

// Normalize a request path for matching. Deliberately conservative: we do NOT
// attempt to decode or resolve the path. If it carries percent-encoding or a
// dot segment we refuse outright rather than risk this matcher and the router
// disagreeing about what the path means (matcher sees a safe path, router
// resolves it to a different route). No legitimate host-agent URL contains
// either — host ids are `host_<ulid>` and sandbox ids are `sbx_<ulid>`.
function suspicious(path: string): boolean {
  return path.includes('%') || path.split('/').some((s) => s === '.' || s === '..');
}

/**
 * Is this METHOD+PATH one of the host-agent's own endpoints?
 *
 * Pure and exported so the tests can assert the full matrix without standing
 * up an HTTP server.
 */
export function isHostRouteAllowed(method: string, path: string): boolean {
  if (suspicious(path)) return false;
  const segs = path.split('/').filter(Boolean);
  const m = method.toUpperCase();
  return ALLOWED.some((r) => {
    if (r.method !== m) return false;
    if (r.segments.length !== segs.length) return false;
    return r.segments.every((want, i) => (want.startsWith(':') ? segs[i].length > 0 : want === segs[i]));
  });
}

/**
 * Confinement decision for an authenticated request.
 *
 * Returns null when the request may proceed, or a short reason string when a
 * host credential reached outside its allowlist (the caller turns it into a
 * 403). Credentials that are not host credentials are never affected.
 */
export function hostConfinementDenial(
  auth: { role?: string | null; hostId?: string | null } | undefined,
  method: string,
  path: string,
): string | null {
  if (auth?.role !== 'host') return null;
  if (isHostRouteAllowed(method, path)) return null;
  return `host credential ${auth.hostId ?? '(unbound)'} is confined to the host-agent endpoints and may not reach ${method} ${path}`;
}
