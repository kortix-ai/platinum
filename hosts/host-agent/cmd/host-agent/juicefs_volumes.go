package main

// Development JuiceFS Shared Volumes.  This is deliberately independent from
// the object-FUSE Shared Volume implementation: JuiceFS is one host-only,
// distributed POSIX client and each sandbox receives only a bind-mounted,
// authorized directory through its own virtiofsd process.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const (
	juicefsMetricsWireVersion   = 1
	juicefsMetricsMaxCounter    = uint64(1<<53 - 1) // exact in JSON/JS and CP DB numerics
	juicefsMetricsMaxAttachment = int64(100000)
	juicefsVolumeWireVersion    = 3
	juicefsGitWireVersion       = 1
	juicefsSnapshotWireVersion  = 2
	// One command carrying many volumes to sample. Its own version, not a bump
	// of the volume wire: CP compares that one for EQUALITY, so bumping it would
	// make every not-yet-rolled host ineligible for all JuiceFS work mid-roll.
	juicefsUsageBatchWireVersion = 1
	// v1 serves /v1/volume-files/<volume>/<op> on the :18048 proxy; v2 adds
	// the mpu-* multipart upload operations. Additive: the control plane
	// gates each operation on a MINIMUM version, so a v1 host keeps serving
	// single-request transfers mid-roll. v3 adds the volumes API: volume
	// create/resize/delete, recursive listing, ranged reads, multi-source
	// copy and create-only batch uploads.
	juicefsFileGatewayWireVersion = 3
	juicefsBootstrapWireVersion   = 1
	juicefsBinaryVersion          = "1.4.1"
	// A status poll may race the original bounded handler after its command
	// response was lost.  Leave the immutable intent in started during this
	// short grace window so an exact later completion can still publish its
	// proof.  After the window, an unprovable operation is fenced as
	// manual_required rather than spun forever by status polling.
	juicefsManualResolutionGrace = 3 * time.Minute
	// `systemctl start` on the Type=simple mount unit returns once the client
	// process is forked, not once the FUSE mount is in /proc/mounts. Judging
	// health at that instant reported a perfectly good bootstrap as uncertain
	// one to two seconds in, which burned the CP's whole retry budget while the
	// filesystem was already formatted and mounted. Wait for the mount the unit
	// was just asked to produce, and only then decide. The deadline exceeds the
	// 45 s object-probe negative cache so a probe taken during start cannot be
	// the answer, and stays well inside every CP command visibility timeout.
	juicefsMountReadyDeadline     = 60 * time.Second
	juicefsMountReadyPollInterval = 250 * time.Millisecond
	// A root JuiceFS FUSE client can die while another client still has dirty
	// directory-quota deltas.  This root-only state is the durable write fence
	// between that failure and a CP-leased, all-writers-quiesced quota repair.
	// It intentionally contains IDs and hard limits only, never a host path or
	// metadata/object-store coordinate.
	// RO transports do not need quota repair, but a dead root FUSE client still
	// invalidates their guest/device/bind identity. Keep a separate durable,
	// CP-visible incident inventory so we never silently leave CP "attached"
	// while the host tore down an RO transport during recovery.
)

var (
	// Mutable only for isolated host-agent tests; production configuration is
	// still the canonical root-owned attachment state directory.
	juicefsAttachmentRoot     = "/var/lib/platinum/juicefs/attachments"
	juicefsOperationStateRoot = "/var/lib/platinum/juicefs/operations"
	juicefsVolumeStateRoot    = "/var/lib/platinum/juicefs/volumes"
	// A checkpoint barrier deliberately has its own durable state. It is not a
	// detach: the guest virtio-fs mount stays present while fsfreeze and the
	// host bind-export RO remount create a two-boundary write fence.
	juicefsCheckpointQuiesceStateRoot = "/var/lib/platinum/juicefs/checkpoint-quiesce"
	juicefsQuotaRecoveryStateRoot     = "/var/lib/platinum/juicefs/quota-recovery"
	juicefsRootRecoveryStateRoot      = "/var/lib/platinum/juicefs/root-recovery"
	// A root-client incident is deliberately independent from its bounded child
	// inventories.  A corrupt/legacy inventory must still give CP a durable
	// filesystem-wide recovery epoch rather than looking like an empty incident.
	juicefsRootRecoveryIncidentStateRoot = "/var/lib/platinum/juicefs/root-recovery-incidents"
	// Closure is a separate, immutable proof journal.  In particular it never
	// "repairs" the historical incomplete transport manifest in-place.
	juicefsTransportClosureStateRoot = "/var/lib/platinum/juicefs/transport-closures"
	// Process-local opaque generation persisted into recovery state. It is not
	// an ID supplied by a guest or caller and lets CP distinguish a later
	// agent recovery incident from a delayed status/repair request.
	juicefsAgentRecoveryGeneration = strconv.FormatInt(time.Now().UTC().UnixNano(), 10)
	// Commands and status probes are handled concurrently. Serializing the
	// final local receipt transition prevents a stale status reader from
	// overwriting an exact handler completion with manual_required.
	juicefsOperationReceiptMu sync.Mutex
	// Recovery fencing is per volume.  Never reuse the command/volume lock
	// here: root recovery may hold its own mutex while a background path needs
	// quota state, which would create an ancestor-lock cycle.
	juicefsQuotaRecoveryLocksMu sync.Mutex
	juicefsQuotaRecoveryLocks   = map[string]*juicefsAttachmentGuard{}
	// Kept as a narrow test seam so Linux receipt-replay tests can prove the
	// gate promotes verified post-state without invoking a real JuiceFS client.
	// Production never replaces it.
	juicefsStartedReceiptReconstructor = juicefsReconstructStartedOperation
	juicefsCreateVolume                = createJuiceFSVolume
	juicefsResizeVolume                = resizeJuiceFSVolume
	juicefsDeleteVolume                = deleteJuiceFSVolume
	// Every JuiceFS client loads directory quotas on its session refresh
	// (--heartbeat 1 in infra/scripts/juicefs-mount.sh). A write through a
	// client that has not loaded a new volume's quota yet is not charged to
	// it, and the quota's accounting then disagrees with the directory
	// forever after (quota check fails). A new quota is therefore not handed
	// out until every client has had several refreshes to load it.
	juicefsQuotaPropagationWait = 5 * time.Second
)

func juicefsQuotaRecoveryLeafLock(volumeID string) func() {
	juicefsQuotaRecoveryLocksMu.Lock()
	g := juicefsQuotaRecoveryLocks[volumeID]
	if g == nil {
		g = &juicefsAttachmentGuard{}
		juicefsQuotaRecoveryLocks[volumeID] = g
	}
	g.refs++
	juicefsQuotaRecoveryLocksMu.Unlock()
	g.mu.Lock()
	return func() {
		g.mu.Unlock()
		juicefsQuotaRecoveryLocksMu.Lock()
		g.refs--
		if g.refs == 0 && juicefsQuotaRecoveryLocks[volumeID] == g {
			delete(juicefsQuotaRecoveryLocks, volumeID)
		}
		juicefsQuotaRecoveryLocksMu.Unlock()
	}
}

var errJuiceFSOperationAlreadyResolved = errors.New("JuiceFS operation receipt was already resolved")

// juicefsPostEffectUncertainError marks the narrow but critical window after a
// remote/filesystem side effect may have happened and before its durable
// readback/evidence has completed. Callers must not collapse this into a
// terminal failure: the control plane retains the operation as uncertain and
// asks status/replays the exact identity instead of compensating blindly.
// Boundary is deliberately a fixed implementation class, never a path, URL,
// tenant ID, command output, or credential.
type juicefsPostEffectUncertainError struct {
	boundary string
	cause    error
}

func (e *juicefsPostEffectUncertainError) Error() string {
	return "JuiceFS post-effect evidence is uncertain: " + e.boundary
}

func (e *juicefsPostEffectUncertainError) Unwrap() error { return e.cause }

func juicefsPostEffectUncertain(boundary string, cause error) error {
	if cause == nil {
		cause = errors.New("post-effect evidence unavailable")
	}
	return &juicefsPostEffectUncertainError{boundary: boundary, cause: cause}
}

func juicefsIsPostEffectUncertain(err error) bool {
	var uncertain *juicefsPostEffectUncertainError
	return errors.As(err, &uncertain)
}

// juicefsCompletionError is the one public/CP/log boundary for host-side
// JuiceFS failures. Filesystem, URL, provider and credential-bearing errors
// may all include raw coordinates, so callers must never forward err.Error()
// from a `volume.juicefs_*` command. Keep the result deliberately small and
// fixed; durable status/receipt state remains the recovery authority.
func juicefsCompletionError(operation, message string, uncertain bool) string {
	if uncertain {
		return "JuiceFS operation outcome is uncertain; query status or replay the same operation"
	}
	if strings.HasPrefix(message, "invalid JuiceFS") || strings.HasPrefix(message, "JuiceFS operation has no durable") {
		return "invalid JuiceFS command payload"
	}
	if operation == "volume.juicefs_status" {
		return "JuiceFS operation status is unavailable"
	}
	return "JuiceFS command failed"
}

// juicefsHostFailureDiagnosis is what the root-only agent journal records for a
// failed `volume.juicefs_*` command, before juicefsCompletionError() redacts
// the copy the control plane is allowed to see.
//
// It reads errMsg — the string EVERY handler sets, and the one the command's
// error branch is gated on — and appends the typed operation error only when
// that says something the string does not. Logging the typed error ALONE
// printed a bare `<nil>` for every handler that sets no typed error: usage,
// create, delete, attach, detach, quiesce, bootstrap, join and the whole git
// family. So the single place an operator was pointed at ("keep the raw error
// in the root-only agent journal") held no diagnosis at all for most of the
// command surface, while the CP had already been given the redacted
// "JuiceFS command failed". Observed live as
// `[juicefs] volume.juicefs_usage failed on this host: <nil>`.
func juicefsHostFailureDiagnosis(errMsg string, opErr error) string {
	if opErr == nil {
		if errMsg == "" {
			return "no diagnosis was recorded for this failure"
		}
		return errMsg
	}
	detail := opErr.Error()
	if errMsg == "" {
		return detail
	}
	if detail == errMsg || strings.Contains(errMsg, detail) {
		return errMsg
	}
	return errMsg + " (" + detail + ")"
}

// Bounded aggregate telemetry for the Development rig. Fields are deliberately
// unlabelled: no org, volume, filename, path, endpoint, database coordinate or
// error text can enter heartbeat metadata/metrics.
type juicefsHeartbeatMetrics struct {
	Version               int64 `json:"version"`
	Commands              int64 `json:"commands"`
	CommandErrors         int64 `json:"commandErrors"`
	CommandLatencyMicros  int64 `json:"commandLatencyMicros"`
	MetadataOps           int64 `json:"metadataOps"`
	MetadataErrors        int64 `json:"metadataErrors"`
	MetadataLatencyMicros int64 `json:"metadataLatencyMicros"`
	ObjectStoreErrors     int64 `json:"objectStoreErrors"`
	QuotaReconciliations  int64 `json:"quotaReconciliations"`
	QuotaDrift            int64 `json:"quotaDrift"`
	AttachOps             int64 `json:"attachOps"`
	DetachOps             int64 `json:"detachOps"`
	SnapshotOps           int64 `json:"snapshotOps"`
	GitOps                int64 `json:"gitOps"`
	RecoveryFailures      int64 `json:"recoveryFailures"`
	// Tenant-side totals read from the client's own /metrics page. MetadataOps
	// above counts only the AGENT's control calls, so a filesystem under heavy
	// guest load and one doing nothing at all reported the same number; these
	// are the counters that actually move with tenant I/O. Optional on the wire
	// so an older control plane simply ignores them.
	//
	// Pointers, because a failed scrape must OMIT them rather than send zero.
	// These reach millions on a working filesystem, and a zero on the one beat
	// the local listener refused is a counter reset: `rate()` would bill the
	// whole accumulated total as a one-scrape spike. Absent is "not measured".
	ClientFuseOps        *int64 `json:"clientFuseOps,omitempty"`
	ClientMetaOps        *int64 `json:"clientMetaOps,omitempty"`
	ClientObjectRequests *int64 `json:"clientObjectRequests,omitempty"`
	ActiveAttachments    int64  `json:"activeAttachments"`
	CacheFreeBytes       int64  `json:"cacheFreeBytes"`
	CachePressure        bool   `json:"cachePressure"`
	MountHealthy         bool   `json:"mountHealthy"`
	// v2 is emitted only behind the explicit development carrier switch after
	// CP's version-gated allowlist is deployed. omitempty preserves the exact
	// v1 wire shape during a staggered rollout.
	CacheUsedBytes         int64 `json:"cacheUsedBytes,omitempty"`
	CacheConfiguredBytes   int64 `json:"cacheConfiguredBytes,omitempty"`
	MetadataDBHealthy      *bool `json:"metadataDbHealthy,omitempty"`
	MetadataDBAgeMillis    int64 `json:"metadataDbAgeMillis,omitempty"`
	ObjectStoreHealthy     *bool `json:"objectStoreHealthy,omitempty"`
	ObjectStoreAgeMillis   int64 `json:"objectStoreAgeMillis,omitempty"`
	ActiveClients          int64 `json:"activeClients,omitempty"`
	MountRecoveryAttempts  int64 `json:"mountRecoveryAttempts,omitempty"`
	MountRecoverySuccesses int64 `json:"mountRecoverySuccesses,omitempty"`
	AttachLatencyMicros    int64 `json:"attachLatencyMicros,omitempty"`
	AttachFailures         int64 `json:"attachFailures,omitempty"`
	DetachLatencyMicros    int64 `json:"detachLatencyMicros,omitempty"`
	DetachFailures         int64 `json:"detachFailures,omitempty"`
	SnapshotLatencyMicros  int64 `json:"snapshotLatencyMicros,omitempty"`
	SnapshotFailures       int64 `json:"snapshotFailures,omitempty"`
	GitLatencyMicros       int64 `json:"gitLatencyMicros,omitempty"`
	GitFailures            int64 `json:"gitFailures,omitempty"`
	// v3 adds the JuiceFS Trash reservoir: the bytes a tenant `rm` moved out of
	// its volume's quota and into the filesystem-wide `.trash`, and the
	// retention that governs how long they stay there. Every field is a
	// host-global aggregate; none of them names an org, a volume, a path, or a
	// file. See juicefs_trash.go, and juicefsTrashAttributionVerdict in
	// particular, for why there is no per-volume breakdown here.
	//
	// TrashMeasured is a pointer so that the ENTIRE v3 block is absent from a
	// v1/v2 payload, which the control plane validates strictly. When it is
	// present and false, the numbers below are meaningless and must be
	// projected as unavailable rather than as zero.
	TrashMeasured *bool `json:"trashMeasured,omitempty"`
	TrashPresent  *bool `json:"trashPresent,omitempty"`
	// Declared is this host's policy; Observed is what the filesystem's own
	// format record says. A divergence between them is the operator signal that
	// a declared retention was never applied.
	TrashRetentionDaysDeclared int64  `json:"trashRetentionDaysDeclared,omitempty"`
	TrashRetentionDaysObserved *int64 `json:"trashRetentionDaysObserved,omitempty"`
	TrashBytes                 int64  `json:"trashBytes,omitempty"`
	TrashInodes                int64  `json:"trashInodes,omitempty"`
	TrashBuckets               int64  `json:"trashBuckets,omitempty"`
	TrashOldestBucketAgeHours  *int64 `json:"trashOldestBucketAgeHours,omitempty"`
	TrashObservationAgeMillis  int64  `json:"trashObservationAgeMillis,omitempty"`
}

var juicefsMetricCounters struct {
	commands, errors, latencyMicros, metadataOps, metadataErrors, metadataLatencyMicros, quotaReconciliations, quotaDrift, attach, detach, snapshots, git, recovery         atomic.Uint64
	attachLatency, attachFailures, detachLatency, detachFailures, snapshotLatency, snapshotFailures, gitLatency, gitFailures, mountRecoveryAttempts, mountRecoverySuccesses atomic.Uint64
}

func juicefsMetricCounter(value uint64) int64 {
	if value > juicefsMetricsMaxCounter {
		return int64(juicefsMetricsMaxCounter)
	}
	return int64(value)
}

func recordJuiceFSCommandMetric(op string, succeeded bool, elapsed time.Duration) {
	juicefsMetricCounters.commands.Add(1)
	if !succeeded {
		juicefsMetricCounters.errors.Add(1)
	}
	if micros := elapsed.Microseconds(); micros > 0 {
		juicefsMetricCounters.latencyMicros.Add(uint64(micros))
	}
	classLatency := uint64(0)
	if micros := elapsed.Microseconds(); micros > 0 {
		classLatency = uint64(micros)
	}
	switch op {
	case "volume.juicefs_attach", "volume.juicefs_root_recovery_attach", "volume.juicefs_recovery_attach":
		juicefsMetricCounters.attach.Add(1)
		juicefsMetricCounters.attachLatency.Add(classLatency)
		if !succeeded {
			juicefsMetricCounters.attachFailures.Add(1)
		}
	case "volume.juicefs_detach", "volume.juicefs_quiesce":
		juicefsMetricCounters.detach.Add(1)
		juicefsMetricCounters.detachLatency.Add(classLatency)
		if !succeeded {
			juicefsMetricCounters.detachFailures.Add(1)
		}
	case "volume.juicefs_snapshot", "volume.juicefs_snapshot_delete", "volume.juicefs_restore":
		juicefsMetricCounters.snapshots.Add(1)
		juicefsMetricCounters.snapshotLatency.Add(classLatency)
		if !succeeded {
			juicefsMetricCounters.snapshotFailures.Add(1)
		}
	default:
		if strings.HasPrefix(op, "volume.juicefs_git_") {
			juicefsMetricCounters.git.Add(1)
			juicefsMetricCounters.gitLatency.Add(classLatency)
			if !succeeded {
				juicefsMetricCounters.gitFailures.Add(1)
			}
		}
	}
}

func juicefsMetricsV2Enabled() bool {
	// CP accepts both wire versions during the additive rollout. A configured
	// Development JuiceFS host emits v2 only when it can populate every
	// required aggregate field (the snapshot falls back to v1 on a failed cache
	// stat), so an upgrade never sends a partial object.
	return os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") == "1"
}

func juicefsHeartbeatMetricSnapshot() juicefsHeartbeatMetrics {
	m := juicefsHeartbeatMetrics{Version: juicefsMetricsWireVersion, Commands: juicefsMetricCounter(juicefsMetricCounters.commands.Load()), CommandErrors: juicefsMetricCounter(juicefsMetricCounters.errors.Load()), CommandLatencyMicros: juicefsMetricCounter(juicefsMetricCounters.latencyMicros.Load()), MetadataOps: juicefsMetricCounter(juicefsMetricCounters.metadataOps.Load()), MetadataErrors: juicefsMetricCounter(juicefsMetricCounters.metadataErrors.Load()), MetadataLatencyMicros: juicefsMetricCounter(juicefsMetricCounters.metadataLatencyMicros.Load()), QuotaReconciliations: juicefsMetricCounter(juicefsMetricCounters.quotaReconciliations.Load()), QuotaDrift: juicefsMetricCounter(juicefsMetricCounters.quotaDrift.Load()), AttachOps: juicefsMetricCounter(juicefsMetricCounters.attach.Load()), DetachOps: juicefsMetricCounter(juicefsMetricCounters.detach.Load()), SnapshotOps: juicefsMetricCounter(juicefsMetricCounters.snapshots.Load()), GitOps: juicefsMetricCounter(juicefsMetricCounters.git.Load()), RecoveryFailures: juicefsMetricCounter(juicefsMetricCounters.recovery.Load())}
	juicefsVolumes.Range(func(_, _ any) bool {
		if m.ActiveAttachments < juicefsMetricsMaxAttachment {
			m.ActiveAttachments++
		}
		return true
	})
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return m
	}
	m.MountHealthy = juicefsRuntimeHealthy(c)
	scrapedMetadataErrors, objectStoreErrors, clientFuseOps, clientMetaOps, clientObjectRequests := juicefsScrapeMountErrors()
	if scrapedMetadataErrors > m.MetadataErrors {
		m.MetadataErrors = scrapedMetadataErrors
	}
	m.ObjectStoreErrors = objectStoreErrors
	if clientFuseOps >= 0 {
		m.ClientFuseOps, m.ClientMetaOps, m.ClientObjectRequests = &clientFuseOps, &clientMetaOps, &clientObjectRequests
	}
	var stat syscall.Statfs_t
	if syscall.Statfs(c.CacheDir, &stat) == nil && stat.Bavail <= uint64(^uint64(0)>>1)/uint64(stat.Bsize) {
		m.CacheFreeBytes = int64(stat.Bavail * uint64(stat.Bsize))
		m.CachePressure = !juicefsCacheHasFreeFloor(c)
		if juicefsMetricsV2Enabled() {
			m.Version = 2
			m.CacheConfiguredBytes = c.CacheSizeMiB << 20
			if stat.Blocks >= stat.Bfree && stat.Bfree <= uint64(^uint64(0)>>1)/uint64(stat.Bsize) {
				m.CacheUsedBytes = int64((stat.Blocks - stat.Bfree) * uint64(stat.Bsize))
			}
			metadataHealthy, metadataAge := juicefsMetadataProbeSnapshot()
			m.MetadataDBHealthy, m.MetadataDBAgeMillis = &metadataHealthy, metadataAge
			objectHealthy, objectAge := juicefsObjectStoreProbeSnapshot()
			m.ObjectStoreHealthy, m.ObjectStoreAgeMillis = &objectHealthy, objectAge
			if m.MountHealthy {
				m.ActiveClients = 1
			}
			m.MountRecoveryAttempts = juicefsMetricCounter(juicefsMetricCounters.mountRecoveryAttempts.Load())
			m.MountRecoverySuccesses = juicefsMetricCounter(juicefsMetricCounters.mountRecoverySuccesses.Load())
			m.AttachLatencyMicros, m.AttachFailures = juicefsMetricCounter(juicefsMetricCounters.attachLatency.Load()), juicefsMetricCounter(juicefsMetricCounters.attachFailures.Load())
			m.DetachLatencyMicros, m.DetachFailures = juicefsMetricCounter(juicefsMetricCounters.detachLatency.Load()), juicefsMetricCounter(juicefsMetricCounters.detachFailures.Load())
			m.SnapshotLatencyMicros, m.SnapshotFailures = juicefsMetricCounter(juicefsMetricCounters.snapshotLatency.Load()), juicefsMetricCounter(juicefsMetricCounters.snapshotFailures.Load())
			m.GitLatencyMicros, m.GitFailures = juicefsMetricCounter(juicefsMetricCounters.gitLatency.Load()), juicefsMetricCounter(juicefsMetricCounters.gitFailures.Load())
			juicefsApplyTrashMetrics(&m, c, time.Now())
		}
	}
	return m
}

// juicefsApplyTrashMetrics promotes the snapshot to v3 once a trash observation
// exists. It is v2's exact pattern and carries v2's exact deploy constraint:
// the control plane validates juicefsMetrics strictly and rejects the WHOLE
// heartbeat body on an unknown shape, so a v3 agent beating at a v2-only
// control plane loses every capability and ages out to `lost`. THE CONTROL
// PLANE SHIPS FIRST. There is no host-side switch for this on purpose — a
// default-off telemetry flag is how a fix ships dead — the ordering is the
// deploy's job, exactly as it was for v2.
//
// The first beats after a restart carry no observation yet and stay at v2
// rather than reporting a zero reservoir that has not been looked at.
func juicefsApplyTrashMetrics(m *juicefsHeartbeatMetrics, c juicefsConfig, now time.Time) {
	obs, have, age := juicefsTrashSnapshot(c, now)
	if !have {
		return
	}
	measured, present := obs.Measured, obs.Present
	m.Version = 3
	m.TrashMeasured, m.TrashPresent = &measured, &present
	m.TrashRetentionDaysDeclared = obs.DeclaredRetentionDays
	if obs.ObservedRetentionKnown {
		observed := obs.ObservedRetentionDays
		m.TrashRetentionDaysObserved = &observed
	}
	m.TrashObservationAgeMillis = juicefsMetricCounter(uint64(max(age.Milliseconds(), 0)))
	if !measured {
		return
	}
	m.TrashBytes, m.TrashInodes, m.TrashBuckets = obs.Bytes, obs.Inodes, obs.Buckets
	if obs.OldestBucketKnown {
		oldest := obs.OldestBucketAgeHours
		m.TrashOldestBucketAgeHours = &oldest
	}
}

// JuiceFS exposes its client counters only on the host-local metrics listener.
// Keep scrape interpretation deliberately aggregate-only: labels (which could
// contain an object key or tenant detail in a future client) are discarded and
// only the maximum matching error counter is retained. A scrape failure is
// represented by mount health/capability, never an invented error value; the
// tenant-op counts come back -1 for the same reason, since zero is a reading.
func juicefsScrapeMountErrors() (metadataErrors, objectErrors, fuseOps, metaOps, objectRequests int64) {
	return juicefsScrapeMountErrorsAt("http://127.0.0.1:9567/metrics")
}

// juicefsMountScrapeBudget bounds the scrape. It is a READ budget, not a buffer:
// the page is streamed a line at a time and nothing larger than one line is ever
// held, so a compromised local listener can waste at most this much wall time
// and no memory. 4 MiB is ~24x allen-metal's measured 170,361-byte page.
const juicefsMountScrapeBudget = 4 << 20

// juicefsScrapeMountMetricName strips the Prometheus label set, which the
// classifier must never see. Labels carry the hostname, the mountpoint, the
// volume name and the bucket; matching over them is how `allen-metal` filed
// every error counter it had as a METADATA error, purely because "allen-metal"
// contains "meta".
func juicefsScrapeMountMetricName(sample string) string {
	if i := strings.IndexByte(sample, '{'); i >= 0 {
		return sample[:i]
	}
	return sample
}

func juicefsScrapeMountErrorsAt(url string) (metadataErrors, objectErrors, fuseOps, metaOps, objectRequests int64) {
	// Unchanged, and it is the heartbeat's latency contract: this runs on every
	// beat. The timeout covers the body read too, which is why it is worth
	// saying what the read now costs — a full streamed read of allen-metal's
	// 169,447-byte page measured 2.4-3.0 ms over five samples, ~85x inside this.
	client := http.Client{Timeout: 250 * time.Millisecond}
	resp, err := client.Get(url)
	if err != nil {
		return 0, 0, -1, -1, -1
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return 0, 0, -1, -1, -1
	}
	// ONE Read IS NOT THE BODY. This used to be `buf := make([]byte, 256<<10);
	// n, _ := resp.Body.Read(buf)`, which returns whatever one chunk the
	// transport happens to hold — 32,768 bytes on loopback. allen-metal's page
	// is 170,361 bytes and its first error counter starts at byte 77,568, so
	// the scrape never saw one: it returned (0, 0) on every heartbeat and
	// `object_store_errors` was a constant zero that read as health.
	//
	// io.LimitReader keeps the bound the old buffer was there to provide while
	// actually reading to it. A line scanner keeps the memory flat.
	scanner := bufio.NewScanner(io.LimitReader(resp.Body, juicefsMountScrapeBudget))
	scanner.Buffer(make([]byte, 0, 64<<10), 64<<10)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) != 2 || !strings.HasPrefix(fields[0], "juicefs_") {
			continue
		}
		name := strings.ToLower(juicefsScrapeMountMetricName(fields[0]))
		// Sum the tenant-op histogram counts across every label set before the
		// error filter below drops them. These are the only series on this page
		// that move with guest I/O rather than with the agent's own calls.
		if strings.HasSuffix(name, "_durations_histogram_seconds_count") {
			if value, err := strconv.ParseFloat(fields[1], 64); err == nil && value >= 0 && value <= float64(juicefsMetricsMaxCounter) {
				switch {
				case strings.Contains(name, "fuse_ops"):
					fuseOps += int64(value)
				case strings.Contains(name, "meta_ops"):
					metaOps += int64(value)
				case strings.Contains(name, "object_request"):
					objectRequests += int64(value)
				}
			}
		}
		if !strings.Contains(name, "error") {
			continue
		}
		value, err := strconv.ParseFloat(fields[1], 64)
		if err != nil || value < 0 || value > float64(juicefsMetricsMaxCounter) {
			continue
		}
		count := int64(value)
		if strings.Contains(name, "object") || strings.Contains(name, "storage") || strings.Contains(name, "s3") {
			if count > objectErrors {
				objectErrors = count
			}
		} else if count > metadataErrors {
			// Everything else the client calls an error is metadata-side or
			// FUSE-side. The old `meta`/`db` name filter dropped
			// juicefs_fuse_ops_io_errors on any host whose labels did not
			// happen to contain "meta" — which is the counter an operator most
			// wants, since it is the one the tenant's I/O produces.
			metadataErrors = count
		}
	}
	return metadataErrors, objectErrors, fuseOps, metaOps, objectRequests
}

type juicefsConfig struct {
	MetaURL, MetaPasswordFile        string
	MetaTLSCAHash                    string
	Endpoint, Region, Bucket, Prefix string
	StorageProjectID                 string
	AccessKey, SecretKey             string
	MountRoot, CacheDir, LogDir      string
	CacheSizeMiB                     int64
	FreeSpaceRatio                   string
	FilesystemName, FilesystemUUID   string
	GitWorkspacesEnabled             bool
}

// The fingerprint is the sole storage identity sent to the control plane. It
// includes the safety-critical non-secret namespace coordinates but never puts
// a raw database URL, endpoint, bucket, prefix, or credential on the wire.
func juicefsConfigFingerprint(c juicefsConfig) (string, error) {
	endpoint, err := juicefsCanonicalEndpoint(c.Endpoint)
	if err != nil {
		return "", err
	}
	prefix := strings.Trim(c.Prefix, "/")
	metaIdentity, err := juicefsMetadataIdentity(c.MetaURL)
	if err != nil {
		return "", err
	}
	metaHash := sha256.Sum256([]byte(metaIdentity))
	ratio, err := strconv.ParseFloat(c.FreeSpaceRatio, 64)
	if err != nil || ratio <= 0 || ratio >= 1 {
		return "", errors.New("invalid JuiceFS cache free-space ratio")
	}
	fields := []string{
		"juicefs-volume-v=2", "juicefs-git-v=1", "juicefs-snapshot-v=1", "juicefs-ce=" + juicefsBinaryVersion,
		c.FilesystemName, strings.ToLower(c.FilesystemUUID), hex.EncodeToString(metaHash[:]), endpoint, c.Region, c.Bucket, prefix,
		c.MountRoot, strconv.FormatInt(c.CacheSizeMiB, 10), strconv.FormatFloat(ratio, 'f', -1, 64), c.MetaTLSCAHash,
	}
	for _, field := range fields {
		if strings.TrimSpace(field) == "" || strings.ContainsAny(field, "\r\n\x00") {
			return "", errors.New("invalid JuiceFS non-secret configuration")
		}
	}
	var framed strings.Builder
	for i, field := range fields {
		if i > 0 {
			framed.WriteByte('|')
		}
		framed.WriteString(strconv.Itoa(len([]byte(field))))
		framed.WriteByte(':')
		framed.WriteString(field)
	}
	sum := sha256.Sum256([]byte(framed.String()))
	return hex.EncodeToString(sum[:]), nil
}

func juicefsCanonicalEndpoint(value string) (string, error) {
	raw := strings.TrimSpace(value)
	if raw == "" {
		return "", errors.New("empty JuiceFS endpoint")
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("invalid JuiceFS endpoint")
	}
	port := u.Port()
	if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
		port = ""
	}
	host := strings.ToLower(u.Hostname())
	if port != "" {
		host += ":" + port
	}
	return strings.ToLower(u.Scheme) + "://" + host + strings.TrimRight(u.EscapedPath(), "/"), nil
}

func juicefsBootstrapFingerprint(c juicefsConfig) (string, error) {
	endpoint, err := juicefsCanonicalEndpoint(c.Endpoint)
	if err != nil {
		return "", err
	}
	metaIdentity, err := juicefsMetadataIdentity(c.MetaURL)
	if err != nil {
		return "", err
	}
	metaHash := sha256.Sum256([]byte(metaIdentity))
	fields := []string{"juicefs-bootstrap-v=2", c.FilesystemName, hex.EncodeToString(metaHash[:]), endpoint, c.Region, c.Bucket, strings.Trim(c.Prefix, "/"), c.MetaTLSCAHash}
	var framed strings.Builder
	for i, field := range fields {
		if field == "" || strings.ContainsAny(field, "\r\n\x00") {
			return "", errors.New("invalid JuiceFS bootstrap configuration")
		}
		if i > 0 {
			framed.WriteByte('|')
		}
		framed.WriteString(strconv.Itoa(len([]byte(field))))
		framed.WriteByte(':')
		framed.WriteString(field)
	}
	sum := sha256.Sum256([]byte(framed.String()))
	return hex.EncodeToString(sum[:]), nil
}

// juicefsStorageIdentityHash is a deliberately narrower, non-secret proof
// for the protected Development acceptance endpoint.  Unlike the scheduler
// fingerprint it includes the provider project identity, allowing a root-only
// S3 audit credential to bind its preferred project/bucket/prefix to every
// actual host without revealing any storage coordinate.
func juicefsStorageIdentityHash(c juicefsConfig) (string, error) {
	endpoint, err := juicefsCanonicalEndpoint(c.Endpoint)
	if err != nil {
		return "", err
	}
	project := strings.ToLower(strings.TrimSpace(c.StorageProjectID))
	if !juicefsScalewayProjectIDValid(project) || !juicefsFilesystemNameValid(c.Prefix) || c.Prefix != c.FilesystemName || c.Bucket == "" {
		return "", errors.New("invalid JuiceFS storage identity")
	}
	fields := []string{"juicefs-storage-identity-v=1", project, endpoint, c.Bucket, c.Prefix}
	var framed strings.Builder
	for i, field := range fields {
		if i > 0 {
			framed.WriteByte('|')
		}
		framed.WriteString(strconv.Itoa(len([]byte(field))))
		framed.WriteByte(':')
		framed.WriteString(field)
	}
	sum := sha256.Sum256([]byte(framed.String()))
	return hex.EncodeToString(sum[:]), nil
}

func juicefsScalewayProjectIDValid(value string) bool {
	if len(value) != 36 {
		return false
	}
	for i, b := range []byte(value) {
		if i == 8 || i == 13 || i == 18 || i == 23 {
			if b != '-' {
				return false
			}
			continue
		}
		if !((b >= 'a' && b <= 'f') || (b >= '0' && b <= '9')) {
			return false
		}
	}
	return true
}

// juicefsMetadataIdentity is a canonical, non-secret metadata coordinate used
// only through a one-way hash. The least-privilege role remains identity (a
// role change must fence the fleet), but the password is explicitly removed so
// routine password rotation cannot create a different filesystem capability.
func juicefsMetadataIdentity(value string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(value))
	// JuiceFS CE 1.4.1 accepts the Go metadata driver spelling `postgres`, not
	// PostgreSQL's common `postgresql` URI alias. Failing this before a
	// heartbeat capability avoids scheduling a host that will later fail mount.
	if err != nil || strings.ToLower(u.Scheme) != "postgres" || u.Hostname() == "" || u.Fragment != "" {
		return "", errors.New("invalid JuiceFS metadata identity")
	}
	username := ""
	if u.User != nil {
		username = u.User.Username()
	}
	if username == "" || strings.ContainsAny(username, "\r\n\x00@:/") {
		return "", errors.New("invalid JuiceFS metadata role identity")
	}
	database := strings.Trim(u.EscapedPath(), "/")
	if (database != "juicefs_dev" && database != "juicefs_staging" && database != "juicefs_prod") || strings.ContainsAny(database, "\r\n\x00") {
		return "", errors.New("invalid dedicated JuiceFS metadata database")
	}
	query := u.Query()
	if len(query) != 5 {
		return "", errors.New("JuiceFS metadata identity must contain bounded TLS pool settings")
	}
	values, hasSSLMode := query["sslmode"]
	if !hasSSLMode || len(values) != 1 {
		return "", errors.New("JuiceFS metadata identity must contain exactly one TLS sslmode")
	}
	sslmode := values[0]
	if sslmode != "verify-ca" && sslmode != "verify-full" {
		return "", errors.New("JuiceFS metadata identity must authenticate TLS")
	}
	rootCert := query.Get("sslrootcert")
	if rootCert != "/etc/platinum/juicefs-meta-ca.pem" || len(query["sslrootcert"]) != 1 {
		return "", errors.New("JuiceFS metadata identity must use the root-only CA file")
	}
	boundedPositive := func(key string, max int64) (int64, error) {
		values, ok := query[key]
		if !ok || len(values) != 1 || values[0] == "" || strings.HasPrefix(values[0], "0") {
			return 0, errors.New("JuiceFS metadata pool setting is invalid")
		}
		n, parseErr := strconv.ParseInt(values[0], 10, 64)
		if parseErr != nil || n < 1 || n > max {
			return 0, errors.New("JuiceFS metadata pool setting is unsafe")
		}
		return n, nil
	}
	// The Development role has a deliberately finite fleet budget. Two mount
	// clients plus a bounded maintenance command fit under the current role
	// CONNLIMIT only when each JuiceFS client is capped at four connections.
	// A larger per-client pool can turn a harmless status/quota probe into an
	// outage by exhausting the metadata role across the two-host canary.
	maxOpen, err := boundedPositive("max_open_conns", 4)
	if err != nil {
		return "", err
	}
	maxIdleValues, ok := query["max_idle_conns"]
	if !ok || len(maxIdleValues) != 1 || maxIdleValues[0] == "" || (strings.HasPrefix(maxIdleValues[0], "0") && maxIdleValues[0] != "0") {
		return "", errors.New("JuiceFS metadata idle pool setting is invalid")
	}
	maxIdle, err := strconv.ParseInt(maxIdleValues[0], 10, 64)
	if err != nil || maxIdle < 0 || maxIdle > maxOpen {
		return "", errors.New("JuiceFS metadata idle pool setting is unsafe")
	}
	maxLife, err := boundedPositive("max_life_time", 86400)
	if err != nil {
		return "", err
	}
	host := strings.ToLower(u.Hostname())
	if port := u.Port(); port != "" && port != "5432" {
		host += ":" + port
	}
	// Deliberately do not include u.User.Password(). The role remains part of
	// the identity so a privilege boundary change fences the fleet, whereas a
	// routine root-only password-file rotation does not.
	return strings.ToLower(u.Scheme) + "://" + username + "@" + host + "/" + database + "?sslmode=" + sslmode + "&sslrootcert=" + rootCert + "&max_open_conns=" + strconv.FormatInt(maxOpen, 10) + "&max_idle_conns=" + strconv.FormatInt(maxIdle, 10) + "&max_life_time=" + strconv.FormatInt(maxLife, 10), nil
}

func juicefsDeploymentLane() string {
	switch os.Getenv("PT_JUICEFS_ENVIRONMENT") {
	case "development":
		return "dev"
	case "staging":
		return "staging"
	case "production":
		return "prod"
	default:
		return ""
	}
}

func juicefsConfigFromEnv() (juicefsConfig, error) {
	lane := juicefsDeploymentLane()
	if lane == "" {
		return juicefsConfig{}, errors.New("JuiceFS host backend requires an explicit deployment environment")
	}
	c := juicefsConfig{
		MetaURL: strings.TrimSpace(os.Getenv("PT_JUICEFS_META_URL")), MetaPasswordFile: strings.TrimSpace(os.Getenv("PT_JUICEFS_META_PASSWORD_FILE")), MetaTLSCAHash: strings.TrimSpace(os.Getenv("PT_JUICEFS_META_TLS_CA_SHA256")),
		Endpoint: strings.TrimSpace(os.Getenv("PT_JUICEFS_S3_ENDPOINT")), Region: strings.TrimSpace(os.Getenv("PT_JUICEFS_S3_REGION")),
		Bucket: strings.TrimSpace(os.Getenv("PT_JUICEFS_S3_BUCKET")), Prefix: strings.Trim(strings.TrimSpace(os.Getenv("PT_JUICEFS_S3_PREFIX")), "/"),
		StorageProjectID: strings.ToLower(strings.TrimSpace(os.Getenv("PT_JUICEFS_S3_PROJECT_ID"))),
		AccessKey:        strings.TrimSpace(os.Getenv("PT_JUICEFS_S3_ACCESS_KEY")), SecretKey: strings.TrimSpace(os.Getenv("PT_JUICEFS_S3_SECRET_KEY")),
		MountRoot: strings.TrimSpace(os.Getenv("PT_JUICEFS_MOUNT_ROOT")), CacheDir: strings.TrimSpace(os.Getenv("PT_JUICEFS_CACHE_DIR")), LogDir: strings.TrimSpace(os.Getenv("PT_JUICEFS_LOG_DIR")),
		FreeSpaceRatio: strings.TrimSpace(os.Getenv("PT_JUICEFS_FREE_SPACE_RATIO")), FilesystemName: strings.TrimSpace(os.Getenv("PT_JUICEFS_FILESYSTEM_NAME")), FilesystemUUID: strings.TrimSpace(os.Getenv("PT_JUICEFS_FILESYSTEM_UUID")),
		GitWorkspacesEnabled: os.Getenv("PT_JUICEFS_GIT_WORKSPACES_ENABLED") == "1",
	}
	if gitEnabled := os.Getenv("PT_JUICEFS_GIT_WORKSPACES_ENABLED"); gitEnabled != "" && gitEnabled != "0" && gitEnabled != "1" {
		return juicefsConfig{}, errors.New("PT_JUICEFS_GIT_WORKSPACES_ENABLED must be 0 or 1")
	}
	// Fail closed on a malformed trash retention. A retention that cannot be
	// parsed is the failure this whole file exists to stop: an unexamined
	// value silently governing how long every tenant's deleted bytes are kept
	// outside every quota. `apply-host-juicefs-env.sh` refuses a bad value
	// before it can ever reach a host, so reaching here means the carrier was
	// edited by hand. See juicefs_trash.go for the declared default and why.
	if _, err := juicefsTrashRetentionDays(); err != nil {
		return juicefsConfig{}, err
	}
	var err error
	if c.CacheSizeMiB, err = strconv.ParseInt(strings.TrimSpace(os.Getenv("PT_JUICEFS_CACHE_SIZE_MIB")), 10, 64); err != nil || c.CacheSizeMiB < 1024 {
		return juicefsConfig{}, errors.New("PT_JUICEFS_CACHE_SIZE_MIB must be at least 1024")
	}
	if c.FreeSpaceRatio == "" {
		return juicefsConfig{}, errors.New("PT_JUICEFS_FREE_SPACE_RATIO is required")
	}
	ratio, err := strconv.ParseFloat(c.FreeSpaceRatio, 64)
	if err != nil || ratio <= 0 || ratio >= 1 {
		return juicefsConfig{}, errors.New("PT_JUICEFS_FREE_SPACE_RATIO must be between zero and one")
	}
	for _, v := range []string{c.MetaURL, c.MetaPasswordFile, c.MetaTLSCAHash, c.Endpoint, c.Region, c.Bucket, c.Prefix, c.StorageProjectID, c.AccessKey, c.SecretKey, c.MountRoot, c.CacheDir, c.LogDir, c.FilesystemName} {
		if v == "" || strings.ContainsAny(v, "\r\n\x00") {
			return juicefsConfig{}, errors.New("incomplete or unsafe JuiceFS configuration")
		}
	}
	if !filepath.IsAbs(c.MountRoot) || !filepath.IsAbs(c.CacheDir) || !filepath.IsAbs(c.LogDir) || !filepath.IsAbs(c.MetaPasswordFile) || c.MountRoot == "/" {
		return juicefsConfig{}, errors.New("JuiceFS paths must be absolute and mount root must not be /")
	}
	if c.MountRoot != "/var/lib/platinum/juicefs/"+lane || !juicefsPathBelowRoot(c.CacheDir) || !juicefsPathBelowRoot(c.LogDir) || juicefsPathsOverlap(c.MountRoot, c.CacheDir) || juicefsPathsOverlap(c.MountRoot, c.LogDir) || juicefsPathsOverlap(c.CacheDir, c.LogDir) {
		return juicefsConfig{}, errors.New("JuiceFS root, cache, and logs must stay under the dedicated Platinum root")
	}
	for _, path := range []string{c.MountRoot, c.CacheDir, c.LogDir, c.MetaPasswordFile} {
		if err := juicefsRejectSymlinkComponents(path); err != nil {
			return juicefsConfig{}, err
		}
	}
	metaURL, err := url.Parse(c.MetaURL)
	if err != nil || (metaURL.Scheme != "postgres" && metaURL.Scheme != "postgresql") || metaURL.Host == "" {
		return juicefsConfig{}, errors.New("PT_JUICEFS_META_URL must be a PostgreSQL URL")
	}
	if strings.Trim(metaURL.Path, "/") != "juicefs_"+lane {
		return juicefsConfig{}, errors.New("PT_JUICEFS_META_URL must target the dedicated deployment-lane logical database")
	}
	if metaURL.User == nil || metaURL.User.Username() == "" {
		return juicefsConfig{}, errors.New("PT_JUICEFS_META_URL must name the dedicated least-privilege JuiceFS role")
	}
	if _, present := metaURL.User.Password(); present {
		return juicefsConfig{}, errors.New("PT_JUICEFS_META_URL must not contain credentials; use password file")
	}
	if _, err := juicefsMetadataIdentity(c.MetaURL); err != nil {
		return juicefsConfig{}, fmt.Errorf("PT_JUICEFS_META_URL is not an allowed non-secret metadata identity: %w", err)
	}
	if len(c.MetaTLSCAHash) != 64 || strings.Trim(c.MetaTLSCAHash, "0123456789abcdef") != "" {
		return juicefsConfig{}, errors.New("JuiceFS metadata CA identity is invalid")
	}
	if got, err := juicefsRootOnlyPEMFileSHA256("/etc/platinum/juicefs-meta-ca.pem"); err != nil || got != c.MetaTLSCAHash {
		return juicefsConfig{}, errors.New("JuiceFS metadata CA file is missing or mismatched")
	}
	if err := validateSharedSubpath(c.Prefix); err != nil || c.Prefix == "." {
		return juicefsConfig{}, errors.New("PT_JUICEFS_S3_PREFIX is invalid")
	}
	if !juicefsFilesystemNameValid(c.FilesystemName) {
		return juicefsConfig{}, errors.New("PT_JUICEFS_FILESYSTEM_NAME must be 3-63 lowercase letters, digits, or hyphens")
	}
	if !juicefsScalewayProjectIDValid(c.StorageProjectID) {
		return juicefsConfig{}, errors.New("PT_JUICEFS_S3_PROJECT_ID must be a lowercase Scaleway project UUID")
	}
	// JuiceFS CE 1.4.1's S3/MinIO clients consume only the first path segment
	// of --bucket, then apply format.Name as their object-key prefix. An
	// arbitrary `/bucket/prefix` suffix therefore gives a false isolation
	// signal. Bind the configured physical prefix to the immutable filesystem
	// name and pass only endpoint/bucket to JuiceFS.
	if c.Prefix != c.FilesystemName {
		return juicefsConfig{}, errors.New("PT_JUICEFS_S3_PREFIX must equal PT_JUICEFS_FILESYSTEM_NAME for JuiceFS CE object isolation")
	}
	// A shared bucket is allowed; an overlapping key namespace is not. CE
	// applies the filesystem name as the physical prefix, so the driver never
	// addresses a key outside it and prefix disjointness is what actually
	// bounds the blast radius. This rule previously demanded a wholly distinct
	// bucket, which no fleet already spending its buckets on CAS and the
	// object-FUSE volumes could satisfy, and it disagreed with `infra/env.sh`,
	// which has always allowed a shared bucket with non-overlapping prefixes.
	//
	// The same policy is enforced in three places — here, in
	// `infra/scripts/apply-host-juicefs-env.sh` and in `infra/env.sh`. This
	// copy is the one that must fail closed even if a local installer bypassed
	// the profile renderer, so keep all three in step.
	for _, existing := range []struct{ bucketKey, prefixKey string }{
		{"PT_S3_BUCKET", "PT_S3_PREFIX"},
		{"PT_VOLUME_S3_BUCKET", "PT_VOLUME_S3_PREFIX"},
	} {
		existingBucket := strings.TrimSpace(os.Getenv(existing.bucketKey))
		if existingBucket == "" || existingBucket != c.Bucket {
			continue
		}
		existingPrefix := strings.Trim(strings.TrimSpace(os.Getenv(existing.prefixKey)), "/")
		if juicefsNamespacesOverlap(c.Prefix, existingPrefix) {
			return juicefsConfig{}, fmt.Errorf("PT_JUICEFS_S3_PREFIX must not overlap %s in the shared bucket", existing.prefixKey)
		}
	}
	if _, err := juicefsBucketURL(c); err != nil {
		return juicefsConfig{}, err
	}
	if c.FilesystemUUID == "" {
		if identity, err := readJuiceFSBootstrapIdentity(); err == nil {
			if identity.Name != c.FilesystemName {
				return juicefsConfig{}, errors.New("verified JuiceFS bootstrap name does not match configured filesystem")
			}
			c.FilesystemUUID = identity.UUID
		}
	} else if identity, err := readJuiceFSBootstrapIdentity(); err == nil && (identity.UUID != c.FilesystemUUID || identity.Name != c.FilesystemName) {
		return juicefsConfig{}, errors.New("JuiceFS configured filesystem identity does not match verified bootstrap identity")
	}
	if identity, err := readJuiceFSBootstrapIdentity(); err == nil {
		expected, fingerprintErr := juicefsBootstrapFingerprint(c)
		if fingerprintErr != nil || identity.ConfigFingerprint != expected {
			return juicefsConfig{}, errors.New("JuiceFS bootstrap storage identity does not match root-only carrier")
		}
	}
	return c, nil
}

func juicefsFilesystemNameValid(name string) bool {
	if len(name) < 3 || len(name) > 63 || name[0] == '-' || name[len(name)-1] == '-' {
		return false
	}
	for _, b := range []byte(name) {
		if (b < 'a' || b > 'z') && (b < '0' || b > '9') && b != '-' {
			return false
		}
	}
	return true
}

const juicefsDedicatedRoot = "/var/lib/platinum/juicefs"

func juicefsPathBelowRoot(path string) bool {
	clean := filepath.Clean(path)
	if clean != path || clean == juicefsDedicatedRoot {
		return false
	}
	rel, err := filepath.Rel(juicefsDedicatedRoot, clean)
	return err == nil && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func juicefsPathsOverlap(a, b string) bool {
	a, b = filepath.Clean(a), filepath.Clean(b)
	for _, pair := range [][2]string{{a, b}, {b, a}} {
		rel, err := filepath.Rel(pair[0], pair[1])
		if err == nil && (rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))) {
			return true
		}
	}
	return false
}

// Configuration is root-owned but a lexical prefix still follows a preplaced
// symlink. Reject each existing component; missing leaf paths are created only
// by the root-only unit after their existing ancestor has been checked.
func juicefsRejectSymlinkComponents(path string) error {
	clean := filepath.Clean(path)
	if clean != path {
		return errors.New("JuiceFS configured path is not canonical")
	}
	current := string(filepath.Separator)
	for _, part := range strings.Split(strings.TrimPrefix(clean, string(filepath.Separator)), string(filepath.Separator)) {
		if part == "" {
			continue
		}
		current = filepath.Join(current, part)
		st, err := os.Lstat(current)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil {
			return errors.New("JuiceFS configured path cannot be inspected")
		}
		if st.Mode()&os.ModeSymlink != 0 {
			return errors.New("JuiceFS configured path must not traverse a symlink")
		}
	}
	return nil
}

// JuiceFS CE takes the metadata password only through META_PASSWORD. Keep the
// durable carrier as a root-only file and read it at the process boundary so
// the host-agent's own environment and command arguments never contain it.
// juicefsReadRootOnlyFile pins the opened inode rather than Lstat then open:
// both the metadata password and Development CA can live below an admin-owned
// directory where a check/open race must not swap in a symlink or a different
// file. CA PEM intentionally permits line breaks; password material does not.
func juicefsReadRootOnlyFile(path string, allowNewlines bool) ([]byte, error) {
	fd, err := syscall.Open(path, syscall.O_RDONLY|syscall.O_CLOEXEC|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, errors.New("root-only file is unavailable")
	}
	f := os.NewFile(uintptr(fd), path)
	defer f.Close()
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil || st.Mode&syscall.S_IFMT != syscall.S_IFREG || st.Uid != 0 || st.Gid != 0 || st.Mode&0o777 != 0o600 {
		return nil, errors.New("root-only file is unavailable")
	}
	contents, err := io.ReadAll(io.LimitReader(f, 1<<20+1))
	if err != nil || len(contents) == 0 || len(contents) > 1<<20 || bytes.IndexByte(contents, 0) >= 0 || (!allowNewlines && bytes.ContainsAny(contents, "\r\n")) {
		return nil, errors.New("root-only file is malformed")
	}
	return contents, nil
}

func juicefsRootOnlyFile(path string) ([]byte, error) {
	return juicefsReadRootOnlyFile(path, false)
}

func juicefsRootOnlyPEMFile(path string) ([]byte, error) {
	contents, err := juicefsReadRootOnlyFile(path, true)
	if err != nil {
		return nil, err
	}
	rest := contents
	count := 0
	for {
		block, tail := pem.Decode(rest)
		if block == nil {
			if len(bytes.TrimSpace(rest)) != 0 || count == 0 {
				return nil, errors.New("root-only CA file is malformed")
			}
			return contents, nil
		}
		if block.Type != "CERTIFICATE" {
			return nil, errors.New("root-only CA file is malformed")
		}
		if _, err := x509.ParseCertificate(block.Bytes); err != nil {
			return nil, errors.New("root-only CA file is malformed")
		}
		count++
		rest = tail
	}
}

func juicefsRootOnlyPEMFileSHA256(path string) (string, error) {
	contents, err := juicefsRootOnlyPEMFile(path)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(contents)
	return hex.EncodeToString(sum[:]), nil
}

type juicefsBootstrapIdentity struct {
	Name              string `json:"name"`
	UUID              string `json:"uuid"`
	ConfigFingerprint string `json:"configFingerprint"`
}

func readJuiceFSBootstrapIdentity() (juicefsBootstrapIdentity, error) {
	var identity juicefsBootstrapIdentity
	if err := readJuiceFSJSON("/var/lib/platinum/juicefs/bootstrap.json", &identity); err != nil || identity.Name == "" || identity.UUID == "" || identity.ConfigFingerprint == "" {
		return juicefsBootstrapIdentity{}, errors.New("verified JuiceFS bootstrap identity is unavailable")
	}
	return identity, nil
}

// juicefsBucketURL is the exact CE storage argument: endpoint plus bucket,
// never a synthetic path prefix. CE prefixes all physical object keys with the
// verified filesystem name, which is separately pinned as c.Prefix.
func juicefsBucketURL(c juicefsConfig) (string, error) {
	endpoint, err := juicefsCanonicalEndpoint(c.Endpoint)
	if err != nil || strings.Contains(strings.TrimPrefix(strings.TrimPrefix(endpoint, "https://"), "http://"), "/") {
		return "", errors.New("PT_JUICEFS_S3_ENDPOINT must be an HTTPS or HTTP origin without credentials, path, query, or fragment")
	}
	if len(c.Bucket) > 255 || c.Bucket == "" || strings.ContainsAny(c.Bucket, "/\\%\x00") {
		return "", errors.New("PT_JUICEFS_S3_BUCKET is invalid")
	}
	return endpoint + "/" + c.Bucket, nil
}

var juicefsSystemctl = func(ctx context.Context, args ...string) error {
	return exec.CommandContext(ctx, "systemctl", args...).Run()
}
var juicefsLookPath = exec.LookPath

// juicefsMountReadyProbe is the one seam that lets a focused test script a
// mount that becomes healthy late, or never. Production always answers with
// the real fenced health check.
var juicefsMountReadyProbe = juicefsRuntimeHealthy

// juicefsAwaitMountReady polls the real health check until the mount the unit
// was just started has actually appeared, or the deadline passes.
//
// It deliberately takes no caller context. Both call sites hand it a context
// that is already partly consumed by the bootstrap script and then cancelled,
// so inheriting one would collapse the wait to nothing -- which is the bug
// this function exists to fix. juicefsRuntimeHealthy bounds each individual
// probe with its own short context.
//
// A genuine failure still reports as one: the returned error names the
// deadline, and the callers wrap it at the same post-effect boundary as
// before, so a mount that never arrives is never mistaken for a fast success.
func juicefsAwaitMountReady(c juicefsConfig, deadline, interval time.Duration) error {
	until := time.Now().Add(deadline)
	for {
		if juicefsMountReadyProbe(c) {
			return nil
		}
		if !time.Now().Before(until) {
			return fmt.Errorf("JuiceFS mount did not become healthy within %s after start", deadline)
		}
		time.Sleep(interval)
	}
}

// These narrow recovery seams isolate only external observations in focused
// tests; retained join journal and receipt replay always use production code.
var juicefsJoinRecoverySystemctl = juicefsSystemctl
var juicefsJoinRecoveryMountState = sharedVolumeMountState
var juicefsJoinRecoveryCacheHasFreeFloor = juicefsCacheHasFreeFloor

var juicefsMetadataProbe = func(ctx context.Context, c juicefsConfig) error {
	// `status` is a bounded root-only metadata round trip. Its output is
	// intentionally discarded because JuiceFS commonly prints the metadata
	// coordinate; neither it nor the error reaches logs/heartbeats. Credentials
	// remain in META_PASSWORD_FILE/host environment, never argv.
	_, err := juicefsCommand(ctx, c, "status", c.MetaURL)
	return err
}

var juicefsJoinRecoveryMetadataProbe = juicefsMetadataProbe

// juicefsObjectStoreProbe performs a descriptor-confined write/fsync/syncfs/
// readback below the hidden system namespace.  It is implemented in the
// Linux confinement file so neither a pathname supplied by a guest nor an
// unpinned string can enter the probe.  The fixed sentinel proves the mounted
// client can complete a real object-store round trip without putting a bucket,
// prefix, path, or error text on the heartbeat wire.
var juicefsObjectStoreProbe = juicefsObjectStoreHealthProbe

var juicefsProbeCache struct {
	sync.Mutex
	at      time.Time
	healthy bool
}

func juicefsMetadataHealthy(c juicefsConfig) bool {
	juicefsProbeCache.Lock()
	if !juicefsProbeCache.at.IsZero() && time.Since(juicefsProbeCache.at) < 5*time.Second {
		healthy := juicefsProbeCache.healthy
		juicefsProbeCache.Unlock()
		return healthy
	}
	juicefsProbeCache.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	err := juicefsMetadataProbe(ctx, c)
	cancel()
	juicefsProbeCache.Lock()
	juicefsProbeCache.at, juicefsProbeCache.healthy = time.Now(), err == nil
	juicefsProbeCache.Unlock()
	return err == nil
}

func juicefsMetadataProbeSnapshot() (bool, int64) {
	juicefsProbeCache.Lock()
	at, healthy := juicefsProbeCache.at, juicefsProbeCache.healthy
	juicefsProbeCache.Unlock()
	if at.IsZero() {
		return false, int64(juicefsMetricsMaxCounter)
	}
	age := time.Since(at).Milliseconds()
	if age < 0 {
		age = 0
	}
	if age > int64(juicefsMetricsMaxCounter) {
		age = int64(juicefsMetricsMaxCounter)
	}
	return healthy, age
}

var juicefsObjectProbeCache struct {
	sync.Mutex
	at         time.Time
	healthy    bool
	running    bool
	generation uint64
}

// juicefsObjectStoreHealthy keeps the positive probe bounded even when a
// disconnected FUSE client gets stuck in an uninterruptible syscall.  At most
// one probe can remain in flight; a timeout fences placement until that probe
// eventually completes and records a fresh result.  This deliberately favors
// a v0 capability over accumulating blocked goroutines or claiming health
// based on an old successful write.
func juicefsObjectStoreHealthy(c juicefsConfig) bool {
	juicefsObjectProbeCache.Lock()
	if !juicefsObjectProbeCache.at.IsZero() && time.Since(juicefsObjectProbeCache.at) < 45*time.Second {
		healthy := juicefsObjectProbeCache.healthy
		juicefsObjectProbeCache.Unlock()
		return healthy
	}
	if juicefsObjectProbeCache.running {
		juicefsObjectProbeCache.Unlock()
		return false
	}
	juicefsObjectProbeCache.running = true
	juicefsObjectProbeCache.Unlock()

	done := make(chan struct{}, 1)
	go func() {
		err := juicefsObjectStoreProbe(c)
		juicefsObjectProbeCache.Lock()
		juicefsObjectProbeCache.at = time.Now()
		juicefsObjectProbeCache.healthy = err == nil
		juicefsObjectProbeCache.running = false
		juicefsObjectProbeCache.Unlock()
		done <- struct{}{}
	}()
	select {
	case <-done:
		juicefsObjectProbeCache.Lock()
		healthy := juicefsObjectProbeCache.healthy
		juicefsObjectProbeCache.Unlock()
		return healthy
	case <-time.After(3 * time.Second):
		juicefsObjectProbeCache.Lock()
		// Keep running=true: the eventual goroutine completion is the only
		// event permitted to clear it. A timed-out probe is not evidence.
		juicefsObjectProbeCache.at = time.Now()
		juicefsObjectProbeCache.healthy = false
		juicefsObjectProbeCache.Unlock()
		return false
	}
}

func juicefsObjectStoreProbeSnapshot() (bool, int64) {
	juicefsObjectProbeCache.Lock()
	at, healthy := juicefsObjectProbeCache.at, juicefsObjectProbeCache.healthy
	juicefsObjectProbeCache.Unlock()
	if at.IsZero() {
		return false, int64(juicefsMetricsMaxCounter)
	}
	age := time.Since(at).Milliseconds()
	if age < 0 {
		age = 0
	}
	if age > int64(juicefsMetricsMaxCounter) {
		age = int64(juicefsMetricsMaxCounter)
	}
	return healthy, age
}

var juicefsRootMountState = struct {
	sync.Mutex
	generation          string
	incidentID          string
	recovering          bool
	fenced              bool
	unhealthySuccessive int
}{fenced: true}

// juicefsGhostExportRestartMu is deliberately separate from root state. A
// stuck Syncfs retains its filesystem identity fence without freezing normal
// root-state observation. Root recovery takes the writer before teardown.
var juicefsGhostExportRestartMu sync.RWMutex

// juicefsAdoptableRecoveryIncident returns the incident already recorded in
// durable recovery state, or "" when none is open. Ordering is lexicographic so
// a host that is already carrying more than one unresolved incident converges
// on the same choice every restart instead of alternating between them.
func juicefsAdoptableRecoveryIncident() string {
	adopt := func(candidate string) string {
		if len(candidate) != 64 {
			return ""
		}
		for _, r := range candidate {
			if (r < '0' || r > '9') && (r < 'a' || r > 'f') {
				return ""
			}
		}
		return candidate
	}
	best := ""
	consider := func(candidate string) {
		if candidate = adopt(candidate); candidate != "" && (best == "" || candidate < best) {
			best = candidate
		}
	}
	scan := func(root string, incidentOf func(string) (string, string, bool)) {
		entries, err := os.ReadDir(root)
		if err != nil {
			return
		}
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			incident, state, ok := incidentOf(strings.TrimSuffix(entry.Name(), ".json"))
			if ok && state != "acknowledged" {
				consider(incident)
			}
		}
	}
	scan(juicefsRootRecoveryIncidentStateRoot, func(id string) (string, string, bool) {
		var state juicefsRootRecoveryIncidentState
		if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(id), &state); err != nil {
			return "", "", false
		}
		return state.IncidentID, state.State, true
	})
	// A root incident record is keyed *by* its identifier, so consolidation
	// cannot re-stamp it the way it re-stamps the quota fences. Whenever one is
	// open it is therefore the canonical choice: adopting anything else would
	// leave the filesystem-level record permanently disagreeing with the rest.
	if best != "" {
		return best
	}
	scan(juicefsQuotaRecoveryStateRoot, func(id string) (string, string, bool) {
		state, err := juicefsReadQuotaRecoveryState(id)
		if err != nil {
			return "", "", false
		}
		return state.QuotaRepairIncidentID, state.State, true
	})
	scan(juicefsRootRecoveryStateRoot, func(id string) (string, string, bool) {
		var state juicefsRootRecoveryState
		if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(id), &state); err != nil {
			return "", "", false
		}
		return state.IncidentID, state.State, true
	})
	scan(juicefsGitQuotaRecoveryStateRoot, func(id string) (string, string, bool) {
		state, err := juicefsReadGitQuotaRecoveryState(id)
		if err != nil {
			return "", "", false
		}
		return state.QuotaRepairIncidentID, state.State, true
	})
	return best
}

// juicefsConsolidateRecoveryIncidents re-stamps still-open, not-yet-dispatched
// recovery records that carry a superseded incident onto the adopted one. A
// host that restarted more than once before this fix already has records under
// two identifiers for the same unresolved loss; without consolidation the two
// alternate forever and the control plane's single recovery epoch can never
// drain either of them. Records that already carry a dispatched operation are
// never touched: their identifier is half of an in-flight receipt.
func juicefsConsolidateRecoveryIncidents(adopted string) {
	if adopted == "" {
		return
	}
	restamped := 0
	if entries, err := os.ReadDir(juicefsQuotaRecoveryStateRoot); err == nil {
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			id := strings.TrimSuffix(entry.Name(), ".json")
			unlock := juicefsQuotaRecoveryLeafLock(id)
			state, err := juicefsReadQuotaRecoveryState(id)
			if err != nil || state.State != "required" || state.OperationID != "" ||
				state.QuotaRepairIncidentID == "" || state.QuotaRepairIncidentID == adopted {
				unlock()
				continue
			}
			state.QuotaRepairIncidentID, state.UpdatedAt = adopted, time.Now().UTC()
			if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(id), state); err != nil {
				unlock()
				log.Printf("[juicefs] could not consolidate the RW quota-recovery fence for %s onto the adopted incident: %v", id, err)
				continue
			}
			unlock()
			restamped++
		}
	}
	if entries, err := os.ReadDir(juicefsGitQuotaRecoveryStateRoot); err == nil {
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			id := strings.TrimSuffix(entry.Name(), ".json")
			state, err := juicefsReadGitQuotaRecoveryState(id)
			if err != nil || state.State != "required" || state.OperationID != "" ||
				state.QuotaRepairIncidentID == "" || state.QuotaRepairIncidentID == adopted {
				continue
			}
			state.QuotaRepairIncidentID, state.UpdatedAt = adopted, time.Now().UTC()
			if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(id), state); err != nil {
				log.Printf("[juicefs] could not consolidate the Git quota-recovery fence for %s onto the adopted incident: %v", id, err)
				continue
			}
			restamped++
		}
	}
	if restamped > 0 {
		log.Printf("[juicefs] consolidated %d superseded recovery record(s) onto the open incident", restamped)
	}
}

func juicefsRecoveryIncidentForRoot(previousRootGeneration string) string {
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	if juicefsRootMountState.incidentID == "" {
		// Durable recovery records outlive the agent process, but the opaque
		// incident is salted with the wall clock, so every restart used to mint
		// a *second* identifier for the one unresolved root-mount loss already
		// on disk. Both were then reported, and the control plane's single
		// Development recovery epoch admits exactly one incident: the second
		// restart escalated the whole namespace to manual_required, which has
		// no operator exit and fences every organization permanently. Adopt the
		// incident already on disk; mint only when no recovery is open.
		if adopted := juicefsAdoptableRecoveryIncident(); adopted != "" {
			juicefsRootMountState.incidentID = adopted
			juicefsConsolidateRecoveryIncidents(adopted)
		} else {
			juicefsRootMountState.incidentID = juicefsOpaqueRecoveryIncident(previousRootGeneration)
		}
	}
	return juicefsRootMountState.incidentID
}

// juicefsLogFenceBlocker names the single reason this host is not advertising
// its JuiceFS capability. Without it a host with a healthy mount, a matching
// fingerprint and every gate green simply reports v0 forever and is silently
// dropped from JuiceFS scheduling — there was no log line anywhere in the
// agent, the units or the control plane that said why, which turned a
// one-line misconfiguration into a blind hunt through the capability code.
// Rate-limited to one line a minute so a persistently fenced host cannot
// flood the journal.
var juicefsFenceLogState struct {
	sync.Mutex
	last   time.Time
	reason string
}

func juicefsLogFenceBlocker(c juicefsConfig) {
	reason := ""
	switch {
	case !juicefsAllQuotaRecoveryFencesAcknowledged():
		reason = "a RW quota-recovery fence is not acknowledged by the control plane"
	case !juicefsAllGitQuotaRecoveryFencesAcknowledged():
		reason = "a Git quota-recovery fence is not acknowledged by the control plane"
	case !juicefsAllRootTransportRecoveriesResolved():
		reason = "a root transport recovery is unresolved"
	case !juicefsAllRootRecoveryIncidentsAcknowledged():
		reason = "a root recovery incident is not acknowledged by the control plane"
	case !juicefsRuntimeHealthyUnfenced(c):
		reason = juicefsRuntimeUnhealthyReason(c)
	default:
		return
	}
	juicefsLogFenceReason(reason)
}

func juicefsLogFenceReason(reason string) {
	juicefsFenceLogState.Lock()
	defer juicefsFenceLogState.Unlock()
	if reason == juicefsFenceLogState.reason && time.Since(juicefsFenceLogState.last) < time.Minute {
		return
	}
	juicefsFenceLogState.last, juicefsFenceLogState.reason = time.Now(), reason
	log.Printf("[juicefs] capability withheld (advertising v0, host will not be scheduled JuiceFS work): %s", reason)
}

// juicefsRuntimeUnhealthyReason mirrors juicefsRuntimeHealthyUnfenced check for
// check so the operator is told which probe failed rather than just "unhealthy".
func juicefsRuntimeUnhealthyReason(c juicefsConfig) string {
	if os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" {
		return "PT_JUICEFS_VOLUMES_ENABLED is not 1"
	}
	if _, err := juicefsLookPath("juicefs"); err != nil {
		return "the juicefs client binary is not on PATH"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if juicefsSystemctl(ctx, "is-active", "--quiet", "platinum-juicefs-mount.service") != nil {
		return "platinum-juicefs-mount.service is not active"
	}
	if st, err := os.Stat(c.MountRoot); err != nil || !st.IsDir() {
		return "the mount root is missing or not a directory"
	}
	fstype, _, present, err := sharedVolumeMountState(c.MountRoot)
	if err != nil || !present {
		return "the mount root is not a mountpoint in this namespace"
	}
	if !strings.Contains(fstype, "juicefs") {
		return "the mount root has fstype " + fstype + ", not a juicefs FUSE mount"
	}
	if !juicefsCacheHasFreeFloor(c) {
		return "the cache filesystem is below PT_JUICEFS_FREE_SPACE_RATIO"
	}
	if !juicefsMetadataHealthy(c) {
		return "the metadata database probe failed"
	}
	if !juicefsObjectStoreHealthy(c) {
		return "the object store probe failed"
	}
	return "an unclassified runtime health probe failed"
}

// juicefsNamespacesOverlap compares two object-store key prefixes as path
// segments, so "a" collides with "a/b" but not with "ab". An empty prefix
// addresses the whole bucket and therefore overlaps everything.
func juicefsNamespacesOverlap(a, b string) bool {
	a, b = strings.Trim(a, "/"), strings.Trim(b, "/")
	if a == "" || b == "" || a == b {
		return true
	}
	return strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func juicefsRootMountFenced() bool {
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	return juicefsRootMountState.recovering || juicefsRootMountState.fenced
}

// juicefsAllQuotaRecoveryFencesAcknowledged is intentionally conservative. A
// missing root directory is harmless on a host that has never fenced a RW
// export; an unreadable record or any non-acknowledged record keeps capability
// v0. A locally completed repair alone is deliberately insufficient: CP must
// durably consume the exact repair receipt before it authorizes new writers.
func juicefsAllQuotaRecoveryFencesAcknowledged() bool {
	entries, err := os.ReadDir(juicefsQuotaRecoveryStateRoot)
	if err != nil {
		return os.IsNotExist(err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		state, err := juicefsReadQuotaRecoveryState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil || state.State != "acknowledged" {
			return false
		}
	}
	return true
}

// A heartbeat carries at most 100 stable child IDs. Do not claim an incident
// inventory is complete when a larger set would be silently truncated: CP
// must take its all-resource fallback rather than completing only page one.
func juicefsQuotaRecoveryInventoryComplete() bool {
	entries, err := os.ReadDir(juicefsQuotaRecoveryStateRoot)
	if err != nil {
		return os.IsNotExist(err)
	}
	pending := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return false
		}
		state, err := juicefsReadQuotaRecoveryState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			return false
		}
		if state.State != "acknowledged" {
			pending++
		}
	}
	return pending <= 100
}

func juicefsAllRootTransportRecoveriesResolved() bool {
	entries, err := os.ReadDir(juicefsRootRecoveryStateRoot)
	if err != nil {
		return os.IsNotExist(err)
	}
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			var state juicefsRootRecoveryState
			if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.State != "acknowledged" {
				return false
			}
		}
	}
	return true
}

func juicefsRootTransportRecoveryInventoryComplete() bool {
	entries, err := os.ReadDir(juicefsRootRecoveryStateRoot)
	if err != nil {
		return os.IsNotExist(err)
	}
	pending := 0
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return false
		}
		var state juicefsRootRecoveryState
		if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.AttachmentID == "" || state.State == "" {
			return false
		}
		if state.State != "acknowledged" {
			pending++
		}
	}
	return pending <= 100
}

func juicefsRootTransportRecoveryManifestForIncident(incidentID string) (int64, string, bool) {
	entries, err := os.ReadDir(juicefsRootRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			count, digest := juicefsRecoveryManifestDigest(nil)
			return count, digest, true
		}
		return 0, "", false
	}
	items := make([]string, 0, len(entries))
	complete := true
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return 0, "", false
		}
		var state juicefsRootRecoveryState
		if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.AttachmentID == "" || state.IncidentID == "" || state.State == "" {
			return 0, "", false
		}
		if state.State == "acknowledged" {
			continue
		}
		if state.IncidentID != incidentID || state.State != "transport_required" {
			complete = false
			continue
		}
		items = append(items, strings.Join([]string{state.AttachmentID, state.VolumeID, state.OrganizationID, state.VolumeGeneration, strconv.FormatInt(state.AttachEpoch, 10), state.IncidentID, state.State}, "\x00"))
	}
	count, digest := juicefsRecoveryManifestDigest(items)
	return count, digest, complete && count <= 100
}

type juicefsRootRecoveryIncidentState struct {
	IncidentID                            string    `json:"incidentId"`
	PreviousRootGeneration                string    `json:"previousRootGeneration"`
	RootGeneration                        string    `json:"rootGeneration"`
	AgentGeneration                       string    `json:"agentGeneration"`
	QuotaRecoveryManifestComplete         bool      `json:"quotaRecoveryManifestComplete"`
	RootTransportRecoveryManifestComplete bool      `json:"rootTransportRecoveryManifestComplete"`
	GitQuotaRecoveryManifestComplete      bool      `json:"gitQuotaRecoveryManifestComplete"`
	QuotaRecoveryCount                    int64     `json:"quotaRecoveryCount"`
	RootTransportRecoveryCount            int64     `json:"rootTransportRecoveryCount"`
	GitQuotaRecoveryCount                 int64     `json:"gitQuotaRecoveryCount"`
	QuotaRecoveryDigest                   string    `json:"quotaRecoveryDigest"`
	RootTransportRecoveryDigest           string    `json:"rootTransportRecoveryDigest"`
	GitQuotaRecoveryDigest                string    `json:"gitQuotaRecoveryDigest"`
	State                                 string    `json:"state"`
	AckOperationID                        string    `json:"ackOperationId,omitempty"`
	UpdatedAt                             time.Time `json:"updatedAt"`
}

func juicefsRootRecoveryIncidentStatePath(incidentID string) string {
	return juicefsStatePath(juicefsRootRecoveryIncidentStateRoot, incidentID)
}

func juicefsRecoveryManifestDigest(items []string) (int64, string) {
	sort.Strings(items)
	h := sha256.New()
	for _, item := range items {
		_, _ = h.Write([]byte(item))
		_, _ = h.Write([]byte{'\n'})
	}
	return int64(len(items)), hex.EncodeToString(h.Sum(nil))
}

func juicefsRootRecoveryIncidentSnapshot(incidentID string) (juicefsRootRecoveryIncidentState, error) {
	qCount, qDigest, qComplete := juicefsQuotaRecoveryManifestForIncident(incidentID)
	rCount, rDigest, rComplete := juicefsRootTransportRecoveryManifestForIncident(incidentID)
	gCount, gDigest, gComplete := juicefsGitQuotaRecoveryManifestForIncident(incidentID)
	return juicefsRootRecoveryIncidentState{QuotaRecoveryManifestComplete: qComplete, RootTransportRecoveryManifestComplete: rComplete, GitQuotaRecoveryManifestComplete: gComplete, QuotaRecoveryCount: qCount, RootTransportRecoveryCount: rCount, GitQuotaRecoveryCount: gCount, QuotaRecoveryDigest: qDigest, RootTransportRecoveryDigest: rDigest, GitQuotaRecoveryDigest: gDigest}, nil
}

// juicefsWriteRootRecoveryIncident persists the parent envelope after every
// material inventory update. attachmentManifestComplete comes from the raw
// attachment-state scan, which is deliberately broader than the derived RO
// transport child records: an unreadable/loose attachment must force CP's
// conservative transport fallback even when no child record was writable.
func juicefsWriteRootRecoveryIncident(incidentID, previousRootGeneration, rootGeneration string, attachmentManifestComplete bool) error {
	if validateSharedID("incident_id", incidentID) != nil || juicefsPublicRootGeneration(previousRootGeneration) == "0" || juicefsPublicRootGeneration(rootGeneration) == "0" {
		return errors.New("invalid JuiceFS root recovery incident identity")
	}
	snapshot, err := juicefsRootRecoveryIncidentSnapshot(incidentID)
	if err != nil {
		return err
	}
	snapshot.RootTransportRecoveryManifestComplete = snapshot.RootTransportRecoveryManifestComplete && attachmentManifestComplete
	snapshot.IncidentID, snapshot.PreviousRootGeneration, snapshot.RootGeneration, snapshot.AgentGeneration, snapshot.State, snapshot.UpdatedAt = incidentID, previousRootGeneration, rootGeneration, juicefsAgentRecoveryGeneration, "required", time.Now().UTC()
	path := juicefsRootRecoveryIncidentStatePath(incidentID)
	var existing juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(path, &existing); err == nil {
		if existing.IncidentID != incidentID || existing.PreviousRootGeneration != previousRootGeneration || existing.AgentGeneration != juicefsAgentRecoveryGeneration {
			return errors.New("JuiceFS root recovery incident conflicts with durable identity")
		}
		if existing.State == "acknowledged" {
			return errors.New("JuiceFS root recovery incident cannot change after acknowledgement")
		}
		// A once-incomplete raw inventory can never become complete by a
		// subsequent re-scan. Keeping false durable prevents a crash between
		// child writes from being represented to CP as an empty exact set.
		snapshot.RootTransportRecoveryManifestComplete = snapshot.RootTransportRecoveryManifestComplete && existing.RootTransportRecoveryManifestComplete
		// Child records are written before/after the transport boundary. Refresh
		// the exact snapshot while required; CP binds the final count+digest in
		// its parent ACK, so a stale heartbeat cannot release this fence.
		return writeJuiceFSJSON(path, snapshot)
	} else if !os.IsNotExist(err) {
		return err
	}
	return writeJuiceFSJSON(path, snapshot)
}

func juicefsRootRecoveryIncidentForBeat() map[string]any {
	entries, err := os.ReadDir(juicefsRootRecoveryIncidentStateRoot)
	if err != nil {
		return nil
	}
	var active *juicefsRootRecoveryIncidentState
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return nil
		}
		var state juicefsRootRecoveryIncidentState
		if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.IncidentID == "" || state.AgentGeneration == "" || juicefsPublicRootGeneration(state.PreviousRootGeneration) == "0" || juicefsPublicRootGeneration(state.RootGeneration) == "0" {
			return nil
		}
		if state.State == "acknowledged" {
			continue
		}
		if state.State != "required" || active != nil {
			return nil
		}
		copy := state
		active = &copy
	}
	if active == nil {
		return nil
	}
	return map[string]any{"incidentId": active.IncidentID, "previousRootGeneration": juicefsPublicRootGeneration(active.PreviousRootGeneration), "rootGeneration": juicefsPublicRootGeneration(active.RootGeneration), "agentGeneration": active.AgentGeneration, "quotaRecoveryManifestComplete": active.QuotaRecoveryManifestComplete, "rootTransportRecoveryManifestComplete": active.RootTransportRecoveryManifestComplete, "gitQuotaRecoveryManifestComplete": active.GitQuotaRecoveryManifestComplete, "quotaRecoveryCount": active.QuotaRecoveryCount, "rootTransportRecoveryCount": active.RootTransportRecoveryCount, "gitQuotaRecoveryCount": active.GitQuotaRecoveryCount, "quotaRecoveryDigest": active.QuotaRecoveryDigest, "rootTransportRecoveryDigest": active.RootTransportRecoveryDigest, "gitQuotaRecoveryDigest": active.GitQuotaRecoveryDigest}
}

func juicefsAllRootRecoveryIncidentsAcknowledged() bool {
	entries, err := os.ReadDir(juicefsRootRecoveryIncidentStateRoot)
	if err != nil {
		return os.IsNotExist(err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return false
		}
		var state juicefsRootRecoveryIncidentState
		if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.State != "acknowledged" {
			return false
		}
	}
	return true
}

// juicefsRestoreQuotaRecoveryFenceFromDisk runs before the first capability
// heartbeat. Recovery records are durable specifically so an agent restart
// cannot erase the cross-host write fence that was established after a FUSE
// client crash. Any unreadable state is also a fence: guessing that a record
// was acknowledged would re-enable RW I/O after an unclean client loss.
func juicefsRestoreQuotaRecoveryFenceFromDisk() {
	fenced := !juicefsAllQuotaRecoveryFencesAcknowledged() || !juicefsAllGitQuotaRecoveryFencesAcknowledged() || !juicefsAllRootTransportRecoveriesResolved() || !juicefsAllRootRecoveryIncidentsAcknowledged()
	juicefsRootMountState.Lock()
	if !juicefsRootMountState.recovering {
		juicefsRootMountState.fenced = fenced
	}
	juicefsRootMountState.Unlock()
}

var errJuiceFSVolumesDisabled = errors.New("JuiceFS host volumes are not enabled")

// juicefsSupervisorCarrier resolves the host carrier for the two entry points
// that acquire a root-mount baseline. It is a package var only as a narrow test
// seam: a real carrier demands the exact production mount root and a root-owned
// metadata CA file, so no unit test can otherwise drive the supervisor at all.
// Production never replaces it.
var juicefsSupervisorCarrier = func() (juicefsConfig, error) {
	if os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" {
		return juicefsConfig{}, errJuiceFSVolumesDisabled
	}
	return juicefsConfigFromEnv()
}

// juicefsEstablishRootMountBaseline is the single place a process acquires its
// root-mount baseline: once at agent start, and again on the supervisor's first
// observation if the agent started before the mount was up.
//
// It closes the pre-heartbeat window after an agent restart. Attachment records
// outlive the agent and pin the FUSE mount generation that backed their export.
// If the current root client differs (or the record is legacy/unreadable), do
// not establish a fresh baseline and advertise capability: first persist the RW
// repair fence and leave transport reconciliation to the exact sandbox recovery
// path.
func juicefsEstablishRootMountBaseline() {
	c, err := juicefsSupervisorCarrier()
	if err != nil {
		return
	}
	generation, err := juicefsMountGenerationProbe(c)
	if err != nil {
		// An absent mount is not a durable fence: this process has observed no
		// root client, so it has admitted nothing over one. The bit would be
		// overwritten by juicefsRestoreQuotaRecoveryFenceFromDisk at the top of
		// the next supervisor tick anyway, and capability stays withheld by the
		// runtime-health gate until a mount is positively healthy.
		return
	}
	// A required durable incident is authoritative across an agent restart.
	// In particular, do this before scanning attachment or Git inventory: those
	// scans can rewrite child fences with this process's agent/root generation
	// before the parent envelope notices that its original identity conflicts.
	// Supported recovery enrollment is a separate CP-authorized operation; a
	// restart may observe the new root client but must not mutate old evidence.
	if !juicefsAllRootRecoveryIncidentsAcknowledged() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation = generation
		juicefsRootMountState.incidentID = juicefsAdoptableRecoveryIncident()
		juicefsRootMountState.fenced = true
		juicefsRootMountState.Unlock()
		return
	}
	states, inventoryErr := juicefsPersistedAttachmentStates()
	if inventoryErr != nil {
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced = true
		juicefsRootMountState.Unlock()
	}
	mismatch, previous := juicefsAttachmentInventoryGenerationMismatch(states, generation)
	mismatch = mismatch || inventoryErr != nil
	attachmentManifestComplete := inventoryErr == nil
	gitMismatch, gitPrevious, gitManifestComplete := juicefsGitWriterManifestNeedsRecovery(generation)
	if !mismatch && !gitMismatch && attachmentManifestComplete && gitManifestComplete {
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation = generation
		if !gitManifestComplete {
			juicefsRootMountState.fenced = true
		}
		juicefsRootMountState.Unlock()
		juicefsGitRecoveryManifestComplete.Store(gitManifestComplete)
		return
	}
	if previous == "" {
		previous = gitPrevious
	}
	if previous == "" {
		// Inventory damage can be the only recovery trigger. Keep the opaque
		// incident distinct even when the old raw mount generation was not
		// recoverable; CP receives nonempty public generations plus explicit
		// false completeness and performs the conservative all-resource pass.
		previous = generation
	}
	incidentID := juicefsRecoveryIncidentForRoot(previous)
	juicefsRootMountState.Lock()
	juicefsRootMountState.generation, juicefsRootMountState.fenced = generation, true
	juicefsRootMountState.Unlock()
	for _, state := range states {
		if state.RootMountGeneration == generation {
			continue
		}
		if state.Meta.Mode == "rw" {
			// This is written before any async guest/device cleanup. Repair
			// itself still rejects a persisted RW state until CP's quiesce
			// command has proven every transport absent.
			if err := juicefsMarkQuotaRepairRequiredForIncident(state.Meta, incidentID, state.RootMountGeneration); err != nil {
				attachmentManifestComplete = false
			}
		}
	}
	// Refresh cached attachment limits from the canonical live quota only after
	// the new root client is positively mounted. This prevents an online resize
	// from being reported later with stale attachment-cache limits.
	_ = juicefsSetQuotaRecoveryRootGeneration(incidentID, generation)
	complete, _ := juicefsMarkGitProjectQuotaRecoveryRequiredForIncident(incidentID, previous, generation)
	gitManifestComplete = gitManifestComplete && complete
	juicefsGitRecoveryManifestComplete.Store(gitManifestComplete)
	if err := juicefsWriteRootRecoveryIncident(incidentID, previous, generation, attachmentManifestComplete); err != nil {
		// Do not advertise capability if the durable incident signal could not
		// be recorded. CP cannot safely infer an empty child inventory.
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced = true
		juicefsRootMountState.Unlock()
	}
}

func juicefsInitializeRootRecoveryFence() {
	juicefsRestoreQuotaRecoveryFenceFromDisk()
	juicefsEstablishRootMountBaseline()
}

// juicefsMaybeUnfenceAfterQuotaRepair is called only after an exact strict
// repair result has been fsync'd. It does not reattach a guest: CP remains the
// owner of every new attachment operation/epoch. It simply makes a healthy
// root client eligible for CP's controlled replay once *all* local recovery
// records are ready.
func juicefsMaybeUnfenceAfterQuotaRepair(c juicefsConfig) {
	if !juicefsAllQuotaRecoveryFencesAcknowledged() || !juicefsAllGitQuotaRecoveryFencesAcknowledged() || !juicefsAllRootTransportRecoveriesResolved() || !juicefsAllRootRecoveryIncidentsAcknowledged() || !juicefsRuntimeHealthyUnfenced(c) {
		juicefsLogFenceBlocker(c)
		return
	}
	// Clear the epoch cache before opening ordinary capability again. The
	// helper repeats the all-ack proof so a later caller cannot use it to erase
	// a still-live incident.
	if !juicefsClearRecoveryIncidentIfAllAcknowledged() {
		return
	}
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	if juicefsRootMountState.fenced && !juicefsRootMountState.recovering {
		juicefsRootMountState.fenced = false
		juicefsMetricCounters.mountRecoverySuccesses.Add(1)
	}
}

// juicefsClearRecoveryIncidentIfAllAcknowledged is deliberately separate for
// testable repeated-loss semantics. A cached opaque incident may be dropped
// only after every durable child and parent record acknowledges the exact
// epoch; the next root loss then mints a distinct incident rather than trying
// to overwrite the acknowledged parent receipt.
func juicefsClearRecoveryIncidentIfAllAcknowledged() bool {
	if !juicefsAllQuotaRecoveryFencesAcknowledged() || !juicefsAllGitQuotaRecoveryFencesAcknowledged() || !juicefsAllRootTransportRecoveriesResolved() || !juicefsAllRootRecoveryIncidentsAcknowledged() {
		return false
	}
	juicefsRootMountState.Lock()
	juicefsRootMountState.incidentID = ""
	juicefsRootMountState.Unlock()
	return true
}

// juicefsQuotaRecoveryForBeat is a bounded, deterministic remediation signal
// for CP.  It contains only stable IDs and hard limits already present in the
// desired attachment/volume model—never a path, org name, provider endpoint,
// command output, or error string. It is not a metric label.
func juicefsQuotaRecoveryForBeat() []map[string]any {
	entries, err := os.ReadDir(juicefsQuotaRecoveryStateRoot)
	if err != nil {
		return []map[string]any{}
	}
	states := make([]juicefsQuotaRecoveryState, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		state, err := juicefsReadQuotaRecoveryState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil || state.State == "acknowledged" {
			continue
		}
		states = append(states, state)
	}
	sort.Slice(states, func(i, j int) bool {
		if states[i].OrganizationID == states[j].OrganizationID {
			return states[i].VolumeID < states[j].VolumeID
		}
		return states[i].OrganizationID < states[j].OrganizationID
	})
	if len(states) > 100 {
		states = states[:100]
	}
	result := make([]map[string]any, 0, len(states))
	for _, state := range states {
		kind := state.State
		// CP's strict heartbeat enum intentionally exposes only states that
		// still require a global fence. A host-local strict repair is not
		// released until the separate ACK stage, so represent durable `ready`
		// as `repairing` rather than invalidating the entire heartbeat.
		if kind == "ready" {
			kind = "repairing"
		}
		if kind != "required" && kind != "repairing" && kind != "manual_required" {
			kind = "manual_required"
		}
		result = append(result, map[string]any{
			"volumeId": state.VolumeID, "organizationId": state.OrganizationID,
			"volumeGeneration": state.VolumeGeneration, "quotaBytes": state.QuotaBytes, "inodeQuota": state.InodeQuota,
			"incidentId": state.QuotaRepairIncidentID, "agentGeneration": state.AgentGeneration,
			"previousRootGeneration": juicefsPublicRootGeneration(state.PreviousRootGeneration),
			"rootGeneration":         juicefsPublicRootGeneration(state.RootGeneration), "state": kind,
		})
	}
	return result
}

type juicefsRootRecoveryState struct {
	IncidentID             string    `json:"incidentId"`
	PreviousRootGeneration string    `json:"previousRootGeneration"`
	RootGeneration         string    `json:"rootGeneration,omitempty"`
	AgentGeneration        string    `json:"agentGeneration"`
	AttachmentID           string    `json:"attachmentId"`
	VolumeID               string    `json:"volumeId"`
	OrganizationID         string    `json:"organizationId"`
	NamespaceFingerprint   string    `json:"namespaceFingerprint"`
	VolumeGeneration       string    `json:"volumeGeneration"`
	AttachEpoch            int64     `json:"attachEpoch"`
	AckOperationID         string    `json:"ackOperationId,omitempty"`
	NewAttachEpoch         int64     `json:"newAttachEpoch,omitempty"`
	State                  string    `json:"state"`
	UpdatedAt              time.Time `json:"updatedAt"`
}

func juicefsRootRecoveryStatePath(attachmentID string) string {
	return juicefsStatePath(juicefsRootRecoveryStateRoot, attachmentID)
}

func juicefsWriteRootTransportRecovery(meta juicefsAttachmentMeta, incidentID, previousRootGeneration, rootGeneration string) error {
	if meta.Mode != "ro" || validateJuiceFSIDs(map[string]string{"attachment_id": meta.AttachmentID, "volume_id": meta.VolumeID, "organization_id": meta.OrganizationID}) != nil || meta.VolumeGeneration == "" || meta.AttachEpoch < 1 || incidentID == "" {
		return errors.New("invalid JuiceFS root recovery transport identity")
	}
	return writeJuiceFSJSON(juicefsRootRecoveryStatePath(meta.AttachmentID), juicefsRootRecoveryState{
		IncidentID: incidentID, PreviousRootGeneration: previousRootGeneration, RootGeneration: rootGeneration,
		AgentGeneration: juicefsAgentRecoveryGeneration, AttachmentID: meta.AttachmentID, VolumeID: meta.VolumeID,
		OrganizationID: meta.OrganizationID, NamespaceFingerprint: meta.NamespaceFingerprint,
		VolumeGeneration: meta.VolumeGeneration, AttachEpoch: meta.AttachEpoch,
		State: "transport_required", UpdatedAt: time.Now().UTC(),
	})
}

func juicefsSetRootTransportRecoveryGeneration(incidentID, rootGeneration string) error {
	entries, err := os.ReadDir(juicefsRootRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		var state juicefsRootRecoveryState
		if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.AttachmentID == "" || state.IncidentID != incidentID || state.State != "transport_required" {
			return errors.New("JuiceFS root transport recovery state is unreadable")
		}
		state.RootGeneration, state.UpdatedAt = rootGeneration, time.Now().UTC()
		if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(state.AttachmentID), state); err != nil {
			return err
		}
	}
	return nil
}

// juicefsRootRecoveryForBeat is a bounded, stable-ID incident inventory for
// torn-down RO exports. The CP validates each entry against its attachment row
// and moves only that exact attachment to pending with a new epoch.
func juicefsRootRecoveryForBeat() []map[string]any {
	entries, err := os.ReadDir(juicefsRootRecoveryStateRoot)
	if err != nil {
		return []map[string]any{}
	}
	states := make([]juicefsRootRecoveryState, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		var state juicefsRootRecoveryState
		if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(strings.TrimSuffix(entry.Name(), ".json")), &state); err != nil || state.AttachmentID == "" {
			// A corrupt incident record must not be silently treated as absent.
			return []map[string]any{}
		}
		if state.State == "acknowledged" {
			continue
		}
		if state.State != "transport_required" {
			return []map[string]any{}
		}
		states = append(states, state)
	}
	sort.Slice(states, func(i, j int) bool { return states[i].AttachmentID < states[j].AttachmentID })
	if len(states) > 100 {
		states = states[:100]
	}
	result := make([]map[string]any, 0, len(states))
	for _, state := range states {
		result = append(result, map[string]any{
			"incidentId": state.IncidentID, "previousRootGeneration": juicefsPublicRootGeneration(state.PreviousRootGeneration),
			"rootGeneration": juicefsPublicRootGeneration(state.RootGeneration), "agentGeneration": state.AgentGeneration,
			"attachmentId": state.AttachmentID, "volumeId": state.VolumeID, "organizationId": state.OrganizationID,
			"volumeGeneration": state.VolumeGeneration, "attachEpoch": state.AttachEpoch, "state": "transport_required",
		})
	}
	return result
}

func acknowledgeJuiceFSRootRecovery(p juicefsRootRecoveryAckRequest) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil || !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS root recovery acknowledgement host is not healthy")
	}
	path := juicefsRootRecoveryStatePath(p.AttachmentID)
	var state juicefsRootRecoveryState
	if err := readJuiceFSJSON(path, &state); err != nil || state.AttachmentID != p.AttachmentID || state.State == "" {
		return nil, errors.New("JuiceFS root recovery acknowledgement state is unavailable")
	}
	if state.IncidentID != p.IncidentID || state.VolumeID != p.VolumeID || state.OrganizationID != p.OrganizationID || state.NamespaceFingerprint != p.NamespaceFingerprint || state.VolumeGeneration != p.VolumeGeneration || state.AttachEpoch != p.OldAttachEpoch || juicefsPublicRootGeneration(state.PreviousRootGeneration) != p.PreviousRootGeneration || juicefsPublicRootGeneration(state.RootGeneration) != p.RootGeneration {
		return nil, errors.New("JuiceFS root recovery acknowledgement conflicts with durable incident identity")
	}
	if state.State == "acknowledged" {
		if state.AckOperationID != p.OperationID || state.NewAttachEpoch != p.NewAttachEpoch {
			return nil, errors.New("JuiceFS root recovery acknowledgement replay conflicts with durable state")
		}
		return juicefsRootRecoveryAckResult(p), nil
	}
	if state.State != "transport_required" {
		return nil, errors.New("JuiceFS root recovery acknowledgement is not eligible")
	}
	// A record is written only after guest/device/virtiofsd/bind absence. Keep
	// it as an acknowledged tombstone rather than unlinking it: a lost receipt
	// can then reconstruct the exact CP transition without trusting a missing
	// file, while capability treats it as resolved.
	state.State, state.AckOperationID, state.NewAttachEpoch, state.UpdatedAt = "acknowledged", p.OperationID, p.NewAttachEpoch, time.Now().UTC()
	if err := writeJuiceFSJSON(path, state); err != nil {
		return nil, juicefsPostEffectUncertain("root recovery acknowledgement durable evidence", err)
	}
	juicefsMaybeUnfenceAfterQuotaRepair(c)
	return juicefsRootRecoveryAckResult(p), nil
}

func juicefsRootRecoveryAckResult(p juicefsRootRecoveryAckRequest) map[string]any {
	return map[string]any{"attachmentId": p.AttachmentID, "volumeId": p.VolumeID, "volumeGeneration": p.VolumeGeneration, "incidentId": p.IncidentID, "previousRootGeneration": p.PreviousRootGeneration, "rootGeneration": p.RootGeneration, "oldAttachEpoch": p.OldAttachEpoch, "newAttachEpoch": p.NewAttachEpoch, "acknowledged": true}
}

func juicefsRootRecoveryAttachResult(p juicefsRootRecoveryAttachRequest) map[string]any {
	return map[string]any{
		"attachmentId": p.AttachmentID, "volumeId": p.VolumeID, "organizationId": p.OrganizationID,
		"volumeGeneration": p.VolumeGeneration, "attachEpoch": p.AttachEpoch,
		"incidentId": p.IncidentID, "quotaRepairLeaseId": p.QuotaRepairLeaseID,
		"guestVerified": true, "recoveryAttached": true,
	}
}

// juicefsRootRecoveryAttachIncidentActive proves the v0-only authority for a
// single recovery-owned transport rebuild.  The parent incident must remain
// required: acknowledging it before the exact rebuilt transports have
// receipts would turn a partial reattach into a generally schedulable host.
func juicefsRootRecoveryAttachIncidentActive(p juicefsRootRecoveryAttachRequest) error {
	incident, err := func() (juicefsRootRecoveryIncidentState, error) {
		var state juicefsRootRecoveryIncidentState
		if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.IncidentID), &state); err != nil {
			return juicefsRootRecoveryIncidentState{}, err
		}
		return state, nil
	}()
	if err != nil || incident.IncidentID != p.IncidentID || incident.State != "required" ||
		incident.AgentGeneration != p.AgentGeneration ||
		juicefsPublicRootGeneration(incident.PreviousRootGeneration) != p.PreviousRootGeneration ||
		juicefsPublicRootGeneration(incident.RootGeneration) != p.RootGeneration {
		return errors.New("JuiceFS recovery-owned attach does not match the active root incident")
	}
	if p.Mode == "rw" {
		state, err := juicefsReadQuotaRecoveryState(p.VolumeID)
		if err != nil || state.State != "acknowledged" || state.VolumeID != p.VolumeID ||
			state.OrganizationID != p.OrganizationID || state.NamespaceFingerprint != p.NamespaceFingerprint ||
			state.VolumeGeneration != p.VolumeGeneration || state.QuotaBytes != p.QuotaBytes ||
			state.InodeQuota != p.InodeQuota || state.QuotaRepairIncidentID != p.IncidentID ||
			state.QuotaRepairLeaseID != p.QuotaRepairLeaseID || state.AgentGeneration != p.AgentGeneration ||
			juicefsPublicRootGeneration(state.PreviousRootGeneration) != p.PreviousRootGeneration ||
			juicefsPublicRootGeneration(state.RootGeneration) != p.RootGeneration {
			return errors.New("JuiceFS recovery-owned RW attach lacks its exact acknowledged repair")
		}
		return nil
	}
	statePath := juicefsRootRecoveryStatePath(p.AttachmentID)
	var state juicefsRootRecoveryState
	if err := readJuiceFSJSON(statePath, &state); err != nil || state.State != "acknowledged" ||
		state.IncidentID != p.IncidentID || state.AttachmentID != p.AttachmentID ||
		state.VolumeID != p.VolumeID || state.OrganizationID != p.OrganizationID ||
		state.NamespaceFingerprint != p.NamespaceFingerprint || state.VolumeGeneration != p.VolumeGeneration ||
		state.NewAttachEpoch != p.AttachEpoch || state.AgentGeneration != p.AgentGeneration ||
		juicefsPublicRootGeneration(state.PreviousRootGeneration) != p.PreviousRootGeneration ||
		juicefsPublicRootGeneration(state.RootGeneration) != p.RootGeneration {
		return errors.New("JuiceFS recovery-owned RO attach lacks its exact acknowledged transport")
	}
	return nil
}

func juicefsRecoveryAttachStaleIdentityMatches(old, next juicefsAttachmentMeta) bool {
	return old.AttachmentID == next.AttachmentID && old.VolumeID == next.VolumeID &&
		old.OrganizationID == next.OrganizationID && old.SandboxID == next.SandboxID &&
		old.MountPath == next.MountPath && old.Subpath == next.Subpath && old.Mode == next.Mode &&
		old.NamespaceFingerprint == next.NamespaceFingerprint && old.VolumeGeneration == next.VolumeGeneration &&
		old.AttachEpoch > 0 && old.AttachEpoch+1 == next.AttachEpoch
}

func juicefsRecoveryAttachmentTransportActive(meta juicefsAttachmentMeta) bool {
	state, err := readJuiceFSAttachmentState(meta.AttachmentID)
	if err != nil || state.RecoveryState != "active" || !juicefsAttachmentIdentityMatches(state.Meta, meta) {
		return false
	}
	return juicefsProvePersistedAttachmentTransport(state, meta.Mode == "ro", "active") == nil
}

// juicefsPrepareRootRecoveryAttach clears only the exact old, already-torn
// down local transport record.  It never treats missing JSON as proof: every
// guest/device/scope/bind component must be negatively proven before the old
// attachment directory can be removed.  A retry after a lost completion is
// allowed to return the existing, positively proven rebuilt transport.
func juicefsPrepareRootRecoveryAttach(p juicefsRootRecoveryAttachRequest) (bool, error) {
	unlock := juicefsAttachmentLock(p.AttachmentID)
	defer unlock()
	if value, ok := juicefsVolumes.Load(p.AttachmentID); ok {
		m := value.(*juicefsVolumeMount)
		if !juicefsAttachmentIdentityMatches(m.meta, p.juicefsAttachmentMeta) {
			return false, errors.New("JuiceFS recovery-owned attach conflicts with an active attachment")
		}
		// The map only says a prior lifecycle goroutine has not removed its
		// pointer. A dead/recovering virtiofsd can remain there after the
		// supervisor persisted replay_required, so never turn map identity into
		// a completion receipt without reopening and proving durable transport.
		if !juicefsRecoveryAttachmentTransportActive(p.juicefsAttachmentMeta) {
			return false, juicefsPostEffectUncertain("recovery-owned attachment replay readback", errors.New("JuiceFS in-memory recovery transport is not positively active"))
		}
		return true, nil
	}
	state, err := readJuiceFSAttachmentState(p.AttachmentID)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, errors.New("JuiceFS recovery-owned attachment state is unreadable")
	}
	if juicefsAttachmentIdentityMatches(state.Meta, p.juicefsAttachmentMeta) {
		if juicefsRecoveryAttachmentTransportActive(p.juicefsAttachmentMeta) {
			return true, nil
		}
		return false, errors.New("JuiceFS recovery-owned attachment state is not positively active")
	}
	if !juicefsRecoveryAttachStaleIdentityMatches(state.Meta, p.juicefsAttachmentMeta) ||
		(state.RecoveryState != "root_mount_recovering" && state.RecoveryState != "quota_repair_required") {
		return false, errors.New("JuiceFS recovery-owned attach conflicts with stale attachment identity")
	}
	old := juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{
		VolumeID: state.Meta.VolumeID, OrganizationID: state.Meta.OrganizationID,
		NamespaceFingerprint: state.Meta.NamespaceFingerprint, VolumeGeneration: state.Meta.VolumeGeneration,
		QuotaBytes: state.Meta.QuotaBytes, InodeQuota: state.Meta.InodeQuota,
	}, AttachmentID: state.Meta.AttachmentID, SandboxID: state.Meta.SandboxID,
		MountPath: state.Meta.MountPath, AttachEpoch: state.Meta.AttachEpoch}
	if err := juicefsProveAttachmentTransportAbsent(old); err != nil {
		return false, errors.New("JuiceFS recovery-owned attach cannot prove the prior transport absent")
	}
	export := filepath.Join(juicefsAttachmentRoot, old.AttachmentID, "export")
	if err := juicefsRemoveAttachmentBase(filepath.Dir(export), export); err != nil {
		return false, juicefsPostEffectUncertain("recovery-owned attachment base cleanup", err)
	}
	if err := os.Remove(juicefsAttachmentStatePath(old.AttachmentID)); err != nil && !os.IsNotExist(err) {
		return false, juicefsPostEffectUncertain("recovery-owned attachment state cleanup", err)
	}
	if err := juicefsProveAttachmentAbsent(old); err != nil {
		return false, juicefsPostEffectUncertain("recovery-owned attachment cleanup proof", err)
	}
	return false, nil
}

func attachJuiceFSRootRecoveryAttachment(p juicefsRootRecoveryAttachRequest) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil || !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS recovery-owned attachment host is not healthy")
	}
	if err := juicefsRootRecoveryAttachIncidentActive(p); err != nil {
		return nil, err
	}
	active, err := juicefsPrepareRootRecoveryAttach(p)
	if err != nil {
		return nil, err
	}
	if active {
		return juicefsRootRecoveryAttachResult(p), nil
	}
	if _, err := attachJuiceFSVolumeWithRootRecovery(p.juicefsAttachmentMeta, true); err != nil {
		return nil, err
	}
	if !juicefsRecoveryAttachmentTransportActive(p.juicefsAttachmentMeta) {
		return nil, juicefsPostEffectUncertain("recovery-owned attachment readback", errors.New("JuiceFS rebuilt attachment cannot be positively verified"))
	}
	return juicefsRootRecoveryAttachResult(p), nil
}

// attachJuiceFSPeerRecoveryAttachment is the counterpart for a healthy peer
// whose own root client did not fail.  The shared filesystem epoch still
// fences normal attaches, so this has a separate command identity and requires
// the same incident/lease-shaped immutable payload.  Unlike the source-v0
// stage it intentionally cannot demand a local source-incident record; that
// record lives only on the host which lost its root FUSE client.  It remains
// constrained to RW recovery transports and requires ordinary local readiness.
func attachJuiceFSPeerRecoveryAttachment(p juicefsRootRecoveryAttachRequest) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	if p.Mode != "rw" {
		return nil, errors.New("JuiceFS peer recovery attach is limited to RW recovery transports")
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || juicefsReady(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("JuiceFS peer recovery attachment host is not ready")
	}
	active, err := juicefsPrepareRootRecoveryAttach(p)
	if err != nil {
		return nil, err
	}
	if active {
		return juicefsRootRecoveryAttachResult(p), nil
	}
	if _, err := attachJuiceFSVolume(p.juicefsAttachmentMeta); err != nil {
		return nil, err
	}
	if !juicefsRecoveryAttachmentTransportActive(p.juicefsAttachmentMeta) {
		return nil, juicefsPostEffectUncertain("peer recovery attachment readback", errors.New("JuiceFS rebuilt attachment cannot be positively verified"))
	}
	return juicefsRootRecoveryAttachResult(p), nil
}

// juicefsRootRecoveryIncidentAckRequest is the parent-stage acknowledgement
// for a filesystem-wide root-client incident. It is intentionally distinct
// from attachment and quota ACKs: when a durable inventory was incomplete CP
// must first repair its conservative all-resource set, then acknowledge this
// exact epoch before the host can ever advertise capability again.
type juicefsRootRecoveryIncidentAckRequest struct {
	OperationID, IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration                       string
	QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete bool
	QuotaRecoveryCount, RootTransportRecoveryCount, GitQuotaRecoveryCount                                  int64
	QuotaRecoveryDigest, RootTransportRecoveryDigest, GitQuotaRecoveryDigest                               string
	ClosureID, FleetDigest, ClosureProofDigest                                                             string
}

func (p *juicefsRootRecoveryIncidentAckRequest) UnmarshalJSON(data []byte) error {
	var raw struct {
		OperationID, IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration                       string
		QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete *bool
		QuotaRecoveryCount, RootTransportRecoveryCount, GitQuotaRecoveryCount                                  int64
		QuotaRecoveryDigest, RootTransportRecoveryDigest, GitQuotaRecoveryDigest                               string
		ClosureID, FleetDigest, ClosureProofDigest                                                             string
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if raw.QuotaRecoveryManifestComplete == nil || raw.RootTransportRecoveryManifestComplete == nil || raw.GitQuotaRecoveryManifestComplete == nil {
		return errors.New("JuiceFS root recovery incident acknowledgement lacks manifest completeness")
	}
	*p = juicefsRootRecoveryIncidentAckRequest{OperationID: raw.OperationID, IncidentID: raw.IncidentID, PreviousRootGeneration: raw.PreviousRootGeneration, RootGeneration: raw.RootGeneration, AgentGeneration: raw.AgentGeneration, QuotaRecoveryManifestComplete: *raw.QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete: *raw.RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete: *raw.GitQuotaRecoveryManifestComplete, QuotaRecoveryCount: raw.QuotaRecoveryCount, RootTransportRecoveryCount: raw.RootTransportRecoveryCount, GitQuotaRecoveryCount: raw.GitQuotaRecoveryCount, QuotaRecoveryDigest: raw.QuotaRecoveryDigest, RootTransportRecoveryDigest: raw.RootTransportRecoveryDigest, GitQuotaRecoveryDigest: raw.GitQuotaRecoveryDigest, ClosureID: raw.ClosureID, FleetDigest: raw.FleetDigest, ClosureProofDigest: raw.ClosureProofDigest}
	return nil
}

func (p juicefsRootRecoveryIncidentAckRequest) validated() error {
	if err := validateJuiceFSIDs(map[string]string{"operation_id": p.OperationID, "incident_id": p.IncidentID, "previous_root_generation": p.PreviousRootGeneration, "root_generation": p.RootGeneration, "agent_generation": p.AgentGeneration}); err != nil {
		return err
	}
	if p.PreviousRootGeneration == "0" || p.RootGeneration == "0" {
		return errors.New("invalid JuiceFS root recovery incident generations")
	}
	if !p.RootTransportRecoveryManifestComplete && (validateSharedID("closure_id", p.ClosureID) != nil || !juicefsRecoveryDigestValid(p.FleetDigest) || !juicefsRecoveryDigestValid(p.ClosureProofDigest)) {
		return errors.New("incomplete root transport acknowledgement lacks supplementary closure")
	}
	if p.QuotaRecoveryCount < 0 || p.RootTransportRecoveryCount < 0 || p.GitQuotaRecoveryCount < 0 || !juicefsRecoveryDigestValid(p.QuotaRecoveryDigest) || !juicefsRecoveryDigestValid(p.RootTransportRecoveryDigest) || !juicefsRecoveryDigestValid(p.GitQuotaRecoveryDigest) {
		return errors.New("invalid JuiceFS root recovery incident manifest")
	}
	return nil
}

func juicefsRecoveryDigestValid(value string) bool {
	if len(value) != sha256.Size*2 {
		return false
	}
	for _, r := range value {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}

func juicefsRootRecoveryIncidentAckResult(p juicefsRootRecoveryIncidentAckRequest) map[string]any {
	r := map[string]any{"incidentId": p.IncidentID, "previousRootGeneration": p.PreviousRootGeneration, "rootGeneration": p.RootGeneration, "agentGeneration": p.AgentGeneration, "quotaRecoveryManifestComplete": p.QuotaRecoveryManifestComplete, "rootTransportRecoveryManifestComplete": p.RootTransportRecoveryManifestComplete, "gitQuotaRecoveryManifestComplete": p.GitQuotaRecoveryManifestComplete, "quotaRecoveryCount": p.QuotaRecoveryCount, "rootTransportRecoveryCount": p.RootTransportRecoveryCount, "gitQuotaRecoveryCount": p.GitQuotaRecoveryCount, "quotaRecoveryDigest": p.QuotaRecoveryDigest, "rootTransportRecoveryDigest": p.RootTransportRecoveryDigest, "gitQuotaRecoveryDigest": p.GitQuotaRecoveryDigest, "acknowledged": true}
	if !p.RootTransportRecoveryManifestComplete {
		r["closureId"], r["fleetDigest"], r["closureProofDigest"] = p.ClosureID, p.FleetDigest, p.ClosureProofDigest
	}
	return r
}

func acknowledgeJuiceFSRootRecoveryIncident(p juicefsRootRecoveryIncidentAckRequest) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS root recovery incident acknowledgement host is not healthy")
	}
	path := juicefsRootRecoveryIncidentStatePath(p.IncidentID)
	var state juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(path, &state); err != nil || state.IncidentID != p.IncidentID || state.State == "" {
		return nil, errors.New("JuiceFS root recovery incident acknowledgement state is unavailable")
	}
	if juicefsPublicRootGeneration(state.PreviousRootGeneration) != p.PreviousRootGeneration || juicefsPublicRootGeneration(state.RootGeneration) != p.RootGeneration || state.AgentGeneration != p.AgentGeneration || state.QuotaRecoveryManifestComplete != p.QuotaRecoveryManifestComplete || state.RootTransportRecoveryManifestComplete != p.RootTransportRecoveryManifestComplete || state.GitQuotaRecoveryManifestComplete != p.GitQuotaRecoveryManifestComplete || state.QuotaRecoveryCount != p.QuotaRecoveryCount || state.RootTransportRecoveryCount != p.RootTransportRecoveryCount || state.GitQuotaRecoveryCount != p.GitQuotaRecoveryCount || state.QuotaRecoveryDigest != p.QuotaRecoveryDigest || state.RootTransportRecoveryDigest != p.RootTransportRecoveryDigest || state.GitQuotaRecoveryDigest != p.GitQuotaRecoveryDigest {
		return nil, errors.New("JuiceFS root recovery incident acknowledgement conflicts with durable identity")
	}
	if state.State == "acknowledged" {
		if state.AckOperationID != p.OperationID {
			return nil, errors.New("JuiceFS root recovery incident acknowledgement replay conflicts with durable state")
		}
		return juicefsRootRecoveryIncidentAckResult(p), nil
	}
	if state.State != "required" {
		return nil, errors.New("JuiceFS root recovery incident acknowledgement is not eligible")
	}
	if !p.RootTransportRecoveryManifestComplete {
		juicefsTransportClosureMu.Lock()
		s := juicefsTransportClosureActive
		if s == nil || s.State != "proved" || s.ClosureID != p.ClosureID || s.FleetDigest != p.FleetDigest {
			juicefsTransportClosureMu.Unlock()
			return nil, errors.New("supplementary transport closure is not the active exact proof")
		}
		s.ProofDigest = p.ClosureProofDigest
		if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, s.ClosureID), *s); err != nil {
			juicefsTransportClosureMu.Unlock()
			return nil, juicefsPostEffectUncertain("supplementary closure aggregate evidence", err)
		}
		juicefsTransportClosureMu.Unlock()
	}
	state.State, state.AckOperationID, state.UpdatedAt = "acknowledged", p.OperationID, time.Now().UTC()
	if err := writeJuiceFSJSON(path, state); err != nil {
		return nil, juicefsPostEffectUncertain("root recovery incident acknowledgement durable evidence", err)
	}
	juicefsMaybeUnfenceAfterQuotaRepair(c)
	return juicefsRootRecoveryIncidentAckResult(p), nil
}

func juicefsConservativeInitRootIncident(p juicefsRootRecoveryConservativeInitRequest) error {
	path := juicefsRootRecoveryIncidentStatePath(p.IncidentID)
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(path, &incident); err != nil || incident.IncidentID != p.IncidentID ||
		incident.State != "required" || incident.AgentGeneration != p.AgentGeneration ||
		juicefsPublicRootGeneration(incident.PreviousRootGeneration) != p.PreviousRootGeneration ||
		juicefsPublicRootGeneration(incident.RootGeneration) != p.RootGeneration {
		return errors.New("JuiceFS conservative recovery does not match the active root incident")
	}
	return nil
}

func juicefsConservativeInitVolume(p juicefsRootRecoveryConservativeInitRequest) (map[string]any, error) {
	if juicefsVolumeHasAttachment(p.VolumeID) || juicefsVolumeHasPersistedAttachment(p.VolumeID) {
		return nil, errors.New("JuiceFS conservative volume recovery requires no local export")
	}
	request := juicefsVolumeRequest{OperationID: p.OperationID, VolumeID: p.VolumeID, OrganizationID: p.OrganizationID,
		NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota}
	unlock := juicefsQuotaRecoveryLeafLock(p.VolumeID)
	defer unlock()
	path := juicefsQuotaRecoveryStatePath(p.VolumeID)
	if prior, err := juicefsReadQuotaRecoveryState(p.VolumeID); err == nil {
		if !juicefsQuotaRecoveryMatches(prior, request) || prior.VolumeGeneration != p.VolumeGeneration ||
			prior.QuotaBytes != p.QuotaBytes || prior.InodeQuota != p.InodeQuota ||
			prior.QuotaRepairIncidentID != p.IncidentID || prior.QuotaRepairLeaseID != p.QuotaRepairLeaseID ||
			prior.AgentGeneration != p.AgentGeneration || juicefsPublicRootGeneration(prior.PreviousRootGeneration) != p.PreviousRootGeneration ||
			juicefsPublicRootGeneration(prior.RootGeneration) != p.RootGeneration ||
			(prior.State != "required" && prior.State != "repairing" && prior.State != "ready" && prior.State != "acknowledged") {
			return nil, errors.New("JuiceFS conservative volume recovery conflicts with durable state")
		}
		return map[string]any{"resourceId": p.VolumeID, "incidentId": p.IncidentID, "quotaRepairLeaseId": p.QuotaRepairLeaseID, "initialized": true}, nil
	} else if !os.IsNotExist(err) {
		return nil, errors.New("JuiceFS conservative volume recovery state is unreadable")
	}
	state := juicefsQuotaRecoveryState{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint,
		VolumeGeneration: p.VolumeGeneration, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota,
		QuotaRepairLeaseID: p.QuotaRepairLeaseID, QuotaRepairIncidentID: p.IncidentID, AgentGeneration: p.AgentGeneration,
		PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, State: "required", UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(path, state); err != nil {
		return nil, juicefsPostEffectUncertain("conservative volume recovery durable evidence", err)
	}
	return map[string]any{"resourceId": p.VolumeID, "incidentId": p.IncidentID, "quotaRepairLeaseId": p.QuotaRepairLeaseID, "initialized": true}, nil
}

func juicefsProjectHasStartedMutation(projectID string) bool {
	entries, err := os.ReadDir(juicefsOperationStateRoot)
	if err != nil {
		return !os.IsNotExist(err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return true
		}
		var receipt juicefsOperationReceipt
		if err := readJuiceFSJSON(juicefsOperationReceiptPath(strings.TrimSuffix(entry.Name(), ".json")), &receipt); err != nil {
			return true
		}
		if receipt.ProjectID == projectID && receipt.State == "started" && juicefsGitCommandMutates(receipt.CommandOp) {
			return true
		}
	}
	return false
}

func juicefsConservativeInitProject(p juicefsRootRecoveryConservativeInitRequest) (map[string]any, error) {
	if juicefsProjectHasStartedMutation(p.ProjectID) {
		return nil, errors.New("JuiceFS conservative Git recovery requires no local mutation")
	}
	path := juicefsGitQuotaRecoveryStatePath(p.ProjectID)
	if prior, err := juicefsReadGitQuotaRecoveryState(p.ProjectID); err == nil {
		if prior.ProjectID != p.ProjectID || prior.OrganizationID != p.OrganizationID || prior.NamespaceFingerprint != p.NamespaceFingerprint ||
			prior.ProjectQuotaBytes != p.ProjectQuotaBytes || prior.ProjectInodeQuota != p.ProjectInodeQuota ||
			prior.QuotaRepairIncidentID != p.IncidentID || prior.QuotaRepairLeaseID != p.QuotaRepairLeaseID ||
			prior.AgentGeneration != p.AgentGeneration || juicefsPublicRootGeneration(prior.PreviousRootGeneration) != p.PreviousRootGeneration ||
			juicefsPublicRootGeneration(prior.RootGeneration) != p.RootGeneration ||
			(prior.State != "required" && prior.State != "repairing" && prior.State != "ready" && prior.State != "acknowledged") {
			return nil, errors.New("JuiceFS conservative Git recovery conflicts with durable state")
		}
		return map[string]any{"resourceId": p.ProjectID, "incidentId": p.IncidentID, "quotaRepairLeaseId": p.QuotaRepairLeaseID, "initialized": true}, nil
	} else if !os.IsNotExist(err) {
		return nil, errors.New("JuiceFS conservative Git recovery state is unreadable")
	}
	state := juicefsGitQuotaRecoveryState{ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint,
		ProjectQuotaBytes: p.ProjectQuotaBytes, ProjectInodeQuota: p.ProjectInodeQuota,
		QuotaRepairLeaseID: p.QuotaRepairLeaseID, QuotaRepairIncidentID: p.IncidentID, AgentGeneration: p.AgentGeneration,
		PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, State: "required", UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(path, state); err != nil {
		return nil, juicefsPostEffectUncertain("conservative Git recovery durable evidence", err)
	}
	return map[string]any{"resourceId": p.ProjectID, "incidentId": p.IncidentID, "quotaRepairLeaseId": p.QuotaRepairLeaseID, "initialized": true}, nil
}

// The production readiness check is kept as a narrow seam so focused receipt
// tests can exercise the idempotent journal transition without a real mount.
var juicefsConservativeInitHostReady = func(p juicefsRootRecoveryConservativeInitRequest) (juicefsConfig, error) {
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsRuntimeHealthyUnfenced(c) || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil {
		return juicefsConfig{}, errors.New("JuiceFS conservative recovery host is unavailable")
	}
	return c, nil
}

// initializeJuiceFSRootRecoveryConservatively is allowed while capability is
// v0, but only under the currently durable root incident. It deliberately does
// not run `quota check`, touch an export, or clear a fence; the following
// lease-bound repair/ACK stages remain the only paths to an unfenced client.
func initializeJuiceFSRootRecoveryConservatively(p juicefsRootRecoveryConservativeInitRequest) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	if err := juicefsConservativeInitRootIncident(p); err != nil {
		return nil, err
	}
	if _, err := juicefsConservativeInitHostReady(p); err != nil {
		return nil, err
	}
	if p.isVolume() {
		return juicefsConservativeInitVolume(p)
	}
	return juicefsConservativeInitProject(p)
}

func juicefsRuntimeHealthy(c juicefsConfig) bool {
	if juicefsRootMountFenced() {
		return false
	}
	return juicefsRuntimeHealthyUnfenced(c)
}

func juicefsRuntimeHealthyUnfenced(c juicefsConfig) bool {
	if os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" {
		return false
	}
	if _, err := juicefsLookPath("juicefs"); err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if juicefsSystemctl(ctx, "is-active", "--quiet", "platinum-juicefs-mount.service") != nil {
		return false
	}
	st, err := os.Stat(c.MountRoot)
	if err != nil || !st.IsDir() {
		return false
	}
	fstype, _, present, err := sharedVolumeMountState(c.MountRoot)
	if err != nil || !present || !strings.Contains(fstype, "juicefs") {
		return false
	}
	if !juicefsCacheHasFreeFloor(c) {
		return false
	}
	if !juicefsMetadataHealthy(c) {
		return false
	}
	if !juicefsObjectStoreHealthy(c) {
		return false
	}
	return true
}

// A recovery owner must prove current dependency state, not reuse a probe
// result captured before the root incident. This deliberately performs a new
// bounded metadata command and only starts the existing single-flight object
// probe after admission. A pre-existing object probe is ambiguous and fails
// closed instead of letting a later cache reset borrow its result.
func juicefsRuntimeHealthyUnfencedFresh(c juicefsConfig) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	if juicefsJoinRecoverySystemctl(ctx, "is-active", "--quiet", "platinum-juicefs-mount.service") != nil {
		cancel()
		return false
	}
	cancel()
	st, err := os.Stat(c.MountRoot)
	if err != nil || !st.IsDir() {
		return false
	}
	fstype, _, present, err := juicefsJoinRecoveryMountState(c.MountRoot)
	if err != nil || !present || !strings.Contains(fstype, "juicefs") || !juicefsJoinRecoveryCacheHasFreeFloor(c) {
		return false
	}
	ctx, cancel = context.WithTimeout(context.Background(), 3*time.Second)
	err = juicefsJoinRecoveryMetadataProbe(ctx, c)
	cancel()
	if err != nil {
		return false
	}
	return juicefsObjectStoreHealthyFresh(c)
}

// juicefsObjectStoreHealthyFresh owns the single-flight slot before releasing
// its lock, so retained-owner recovery can never borrow a concurrent or cached
// object observation. It retains the ordinary bounded-probe behavior: an
// uninterruptible probe remains marked running until its own completion.
func juicefsObjectStoreHealthyFresh(c juicefsConfig) bool {
	juicefsObjectProbeCache.Lock()
	if juicefsObjectProbeCache.running {
		juicefsObjectProbeCache.Unlock()
		return false
	}
	juicefsObjectProbeCache.generation++
	generation := juicefsObjectProbeCache.generation
	juicefsObjectProbeCache.at = time.Time{}
	juicefsObjectProbeCache.healthy = false
	juicefsObjectProbeCache.running = true
	juicefsObjectProbeCache.Unlock()

	done := make(chan bool, 1)
	go func() {
		err := juicefsObjectStoreProbe(c)
		healthy := err == nil
		juicefsObjectProbeCache.Lock()
		if juicefsObjectProbeCache.generation == generation {
			juicefsObjectProbeCache.at = time.Now()
			juicefsObjectProbeCache.healthy = healthy
			juicefsObjectProbeCache.running = false
		}
		juicefsObjectProbeCache.Unlock()
		juicefsObjectStoreFreshPublished()
		done <- healthy
	}()
	select {
	case healthy := <-done:
		return healthy
	case <-time.After(3 * time.Second):
		juicefsObjectProbeCache.Lock()
		if juicefsObjectProbeCache.generation == generation && juicefsObjectProbeCache.running {
			juicefsObjectProbeCache.at = time.Now()
			juicefsObjectProbeCache.healthy = false
		}
		juicefsObjectProbeCache.Unlock()
		return false
	}
}

// Test-only scheduling seam for the instant after a fresh probe publishes its
// cache result but before its caller receives the per-probe result. Production
// leaves it as a no-op; it does not alter probe admission or evidence.
var juicefsObjectStoreFreshPublished = func() {}

var juicefsMountGenerationProbe = juicefsRootMountGeneration

// juicefsRootProbeClass is the verdict of one root-client liveness probe.
// Only "lost" is evidence of a loss; "unknown" means the probe itself could not
// answer (a hung or failed systemctl with no direct proof either way) and must
// never be counted toward a teardown.
type juicefsRootProbeClass string

const (
	juicefsRootProbeHealthy juicefsRootProbeClass = "healthy"
	juicefsRootProbeUnknown juicefsRootProbeClass = "unknown"
	juicefsRootProbeLost    juicefsRootProbeClass = "lost"
)

// juicefsRootLostThreshold is the number of consecutive definitive losses the
// supervisor needs before it tears down every transport on the host.
const juicefsRootLostThreshold = 3

// Seams for focused tests: the systemctl bound and the direct mount probe.
var juicefsRootProbeSystemctlTimeout = 5 * time.Second
var juicefsRootMountDirectProbe = juicefsRootMountDirectProbeFS

// fuseSuperMagic is FUSE_SUPER_MAGIC from linux/magic.h.
const fuseSuperMagic = 0x65735546

var juicefsRootDirectProbeInFlight atomic.Bool

// juicefsRootMountDirectProbeFS proves the root client from the kernel side,
// without systemd: statfs must name a FUSE superblock and a stat of the root
// must not answer ENOTCONN/EIO. Both calls can block on a wedged daemon, so
// they run bounded; a probe still stuck from an earlier tick is not stacked.
func juicefsRootMountDirectProbeFS(mountRoot string) (juicefsRootProbeClass, string) {
	if !juicefsRootDirectProbeInFlight.CompareAndSwap(false, true) {
		return juicefsRootProbeUnknown, "direct mount probe is still blocked"
	}
	type verdict struct {
		class  juicefsRootProbeClass
		reason string
	}
	done := make(chan verdict, 1)
	go func() {
		defer juicefsRootDirectProbeInFlight.Store(false)
		var st syscall.Statfs_t
		if err := syscall.Statfs(mountRoot, &st); err != nil {
			if errors.Is(err, syscall.ENOTCONN) || errors.Is(err, syscall.EIO) {
				done <- verdict{juicefsRootProbeLost, "root mount is not connected"}
				return
			}
			done <- verdict{juicefsRootProbeUnknown, "statfs failed: " + err.Error()}
			return
		}
		if int64(st.Type) != fuseSuperMagic {
			done <- verdict{juicefsRootProbeUnknown, "root path is not a FUSE superblock"}
			return
		}
		if _, err := os.Stat(mountRoot); err != nil {
			if errors.Is(err, syscall.ENOTCONN) || errors.Is(err, syscall.EIO) {
				done <- verdict{juicefsRootProbeLost, "root mount is not connected"}
				return
			}
			done <- verdict{juicefsRootProbeUnknown, "stat failed: " + err.Error()}
			return
		}
		done <- verdict{juicefsRootProbeHealthy, ""}
	}()
	select {
	case v := <-done:
		return v.class, v.reason
	case <-time.After(2 * time.Second):
		return juicefsRootProbeUnknown, "direct mount probe timed out"
	}
}

// juicefsSystemctlIndeterminate reports whether a systemctl failure says
// nothing about the unit: the call timed out, could not run, or was killed.
// Only a completed systemctl that exited non-zero is a unit verdict.
func juicefsSystemctlIndeterminate(ctx context.Context, err error) bool {
	if ctx.Err() != nil {
		return true
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return true
	}
	return exitErr.ExitCode() <= 0
}

// juicefsRootClientLost answers the only question that may tear down every
// transport on this host: is the root JuiceFS client actually GONE?
//
// It deliberately does NOT consult the dependency probes. Those measure the
// metadata database and the object store, and folding them into the recovery
// trigger is what fenced a live host: a single 30-second object-store PUT
// stall timed out the probe, that timeout is cached negative for 45s, so the
// supervisor counted consecutive "unhealthy" ticks and entered root-mount
// recovery against a client that had never moved. The fence it wrote claimed
// the loss of a generation it simultaneously recorded as still current.
//
// A systemctl that times out or cannot run is not evidence either: a busy or
// wedged PID 1 once fenced a host whose mount unit had been active for days.
// Such a probe is "unknown" unless the kernel proves the client directly
// (generation unchanged across the probe, FUSE superblock, root answers stat),
// in which case the client is healthy; ENOTCONN/EIO is still a loss.
//
// Dependency health still withholds capability through juicefsRuntimeHealthy;
// it simply no longer destroys anything. A wedged-but-present client stays
// fail-closed at v0 until it recovers or an operator restarts the unit, which
// is safer than tearing down every organization's transports because object
// storage was briefly slow.
var juicefsRootClientLost = func(c juicefsConfig) (juicefsRootProbeClass, string) {
	before, err := juicefsMountGenerationProbe(c)
	if err != nil {
		return juicefsRootProbeLost, "root mount entry is absent"
	}
	ctx, cancel := context.WithTimeout(context.Background(), juicefsRootProbeSystemctlTimeout)
	defer cancel()
	if err := juicefsSystemctl(ctx, "is-active", "--quiet", "platinum-juicefs-mount.service"); err != nil {
		if !juicefsSystemctlIndeterminate(ctx, err) {
			return juicefsRootProbeLost, "mount unit is not active"
		}
		systemctlReason := "systemctl is-active was indeterminate: " + err.Error()
		after, err := juicefsMountGenerationProbe(c)
		if err != nil || after != before {
			return juicefsRootProbeUnknown, systemctlReason + "; root mount generation moved during the probe"
		}
		class, reason := juicefsRootMountDirectProbe(c.MountRoot)
		if class == juicefsRootProbeHealthy {
			return juicefsRootProbeHealthy, systemctlReason + "; kernel proves the root client present"
		}
		return class, systemctlReason + "; " + reason
	}
	// A dead FUSE daemon can leave its mount entry in place; the superblock
	// then answers ENOTCONN. That is a real loss with an unchanged generation.
	if class, reason := juicefsRootMountDirectProbe(c.MountRoot); class == juicefsRootProbeLost {
		return class, reason
	}
	return juicefsRootProbeHealthy, ""
}

// juicefsRootMountGeneration derives a kernel mount generation, not a path
// string. FUSE can be restarted at the same pathname; the mountinfo ID and
// device tuple change, which is the fence for every bind export pinned to the
// old superblock. The value remains host-local and is never reported.
func juicefsRootMountGeneration(c juicefsConfig) (string, error) {
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return "", err
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`).Replace
	var generation string
	for _, line := range strings.Split(string(b), "\n") {
		sep := strings.Index(line, " - ")
		if sep < 0 {
			continue
		}
		pre, post := strings.Fields(line[:sep]), strings.Fields(line[sep+3:])
		if len(pre) < 5 || len(post) < 2 || unescape(pre[4]) != c.MountRoot || !strings.Contains(post[0], "juicefs") {
			continue
		}
		generation = pre[0] + "\x00" + pre[2] + "\x00" + post[0]
	}
	if generation == "" {
		return "", errors.New("JuiceFS root mount generation is absent")
	}
	return generation, nil
}

// juicefsQuiesceForRootMountRecovery removes one transport before replacing
// the host-only JuiceFS client. It never lazily unmounts: guest absence,
// host syncfs, CH device removal, virtiofsd stop and bind unmount must all be
// positively confirmed or the durable attachment remains fenced.
func juicefsQuiesceForRootMountRecovery(m *juicefsVolumeMount) error {
	if m == nil {
		return errors.New("JuiceFS root recovery attachment is unavailable")
	}
	unlock := juicefsAttachmentLock(m.meta.AttachmentID)
	defer unlock()
	if current, ok := juicefsVolumes.Load(m.meta.AttachmentID); !ok || current != m {
		return nil
	}
	api, live := juicefsMountStillLive(m)
	if !live {
		juicefsMarkRecovery(m, "root_mount_replay_required", errors.New("sandbox lifecycle identity changed"))
		return errors.New("JuiceFS root recovery sandbox identity is uncertain")
	}
	if _, err := juicefsUnmountGuestIfMounted(m.meta.SandboxID, m.meta.MountPath); err != nil {
		juicefsMarkRecovery(m, "root_mount_replay_required", err)
		return errors.New("JuiceFS root recovery guest unmount is uncertain")
	}
	if err := juicefsSyncFS(m.export); err != nil {
		juicefsMarkRecovery(m, "flush_uncertain", err)
		return errors.New("JuiceFS root recovery host flush is uncertain")
	}
	if err := juicefsRemoveStaleCHDevice(api, m.meta.AttachmentID); err != nil {
		juicefsMarkRecovery(m, "root_mount_replay_required", err)
		return errors.New("JuiceFS root recovery device removal is uncertain")
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		juicefsMarkRecovery(m, "root_mount_replay_required", err)
		return err
	}
	if err := unmountJuiceFSExport(m.export); err != nil {
		juicefsMarkRecovery(m, "root_mount_replay_required", err)
		return err
	}
	juicefsVolumes.Delete(m.meta.AttachmentID)
	if err := writeJuiceFSAttachmentState(m, "root_mount_recovering", ""); err != nil {
		return err
	}
	return nil
}

func juicefsRecoverRootMount(c juicefsConfig) (string, error) {
	juicefsGhostExportRestartMu.Lock()
	defer juicefsGhostExportRestartMu.Unlock()
	juicefsRootMountState.Lock()
	previousRootGeneration := juicefsRootMountState.generation
	juicefsRootMountState.Unlock()
	if juicefsPublicRootGeneration(previousRootGeneration) == "0" {
		// Recovery is only meaningful against an observed baseline; the supervisor
		// never calls this without one. Fail closed so no future caller can mint an
		// incident whose previous generation is fabricated from the agent's start
		// time — such a record is unprovable and unacknowledgeable, and it fences
		// every volume in every org.
		return "", errors.New("JuiceFS root recovery requires an observed root generation")
	}
	incidentID := juicefsRecoveryIncidentForRoot(previousRootGeneration)
	attachmentManifestComplete := juicefsMarkPersistedRWAttachmentsForIncident(incidentID, previousRootGeneration)
	gitManifestComplete, gitRecoveryErr := juicefsMarkGitProjectQuotaRecoveryRequiredForIncident(incidentID, previousRootGeneration, previousRootGeneration)
	if gitRecoveryErr != nil {
		gitManifestComplete = false
	}
	juicefsGitRecoveryManifestComplete.Store(gitManifestComplete)
	// Persist the parent before tearing down a single transport.  Even an empty
	// or unreadable child inventory is an incident: CP must use its conservative
	// all-volume/all-project fallback rather than infer that no writer existed.
	if err := juicefsWriteRootRecoveryIncident(incidentID, previousRootGeneration, previousRootGeneration, attachmentManifestComplete); err != nil {
		return "", errors.New("JuiceFS root recovery incident could not be persisted")
	}
	attachments := make([]*juicefsVolumeMount, 0)
	juicefsVolumes.Range(func(_, value any) bool {
		attachments = append(attachments, value.(*juicefsVolumeMount))
		return true
	})
	// Persisted inactive RW attachments are covered above as well as active
	// ones. A generation failure cannot make a dormant desired export disappear
	// from the global strict-repair set.
	for _, m := range attachments {
		if err := juicefsQuiesceForRootMountRecovery(m); err != nil {
			// A live attachment that could not be quiesced is not represented by
			// a complete child manifest. Persist that fact before returning so CP
			// cannot mistake a prefix of the inventory for the full set.
			attachmentManifestComplete = false
			_ = juicefsWriteRootRecoveryIncident(incidentID, previousRootGeneration, previousRootGeneration, false)
			return "", err
		}
		if m.meta.Mode == "ro" {
			// The transport is now positively absent. Persist the exact RO
			// attachment inventory before replacing the root client so CP never
			// remains authoritative for an attachment that this host removed.
			if err := juicefsWriteRootTransportRecovery(m.meta, incidentID, previousRootGeneration, ""); err != nil {
				attachmentManifestComplete = false
				_ = juicefsWriteRootRecoveryIncident(incidentID, previousRootGeneration, previousRootGeneration, false)
				return "", errors.New("JuiceFS root transport recovery could not be persisted")
			}
			if err := juicefsWriteRootRecoveryIncident(incidentID, previousRootGeneration, previousRootGeneration, attachmentManifestComplete); err != nil {
				return "", errors.New("JuiceFS root transport incident evidence could not be persisted")
			}
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	err := juicefsSystemctl(ctx, "restart", "platinum-juicefs-mount.service")
	cancel()
	if err != nil {
		return "", errors.New("JuiceFS root mount supervised restart failed")
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if juicefsRuntimeHealthyUnfenced(c) {
			if generation, err := juicefsMountGenerationProbe(c); err == nil {
				if err := juicefsWriteRootRecoveryIncident(incidentID, previousRootGeneration, generation, attachmentManifestComplete); err != nil {
					return "", errors.New("JuiceFS root recovery generation could not be persisted")
				}
				if err := juicefsSetQuotaRecoveryRootGeneration(incidentID, generation); err != nil {
					return "", errors.New("JuiceFS quota-recovery generation evidence could not be persisted")
				}
				if err := juicefsSetGitQuotaRecoveryRootGeneration(incidentID, generation); err != nil {
					return "", errors.New("JuiceFS Git quota-recovery generation evidence could not be persisted")
				}
				if err := juicefsSetRootTransportRecoveryGeneration(incidentID, generation); err != nil {
					return "", errors.New("JuiceFS root transport generation evidence could not be persisted")
				}
				// Do not host-locally rebuild any guest export here.  Even an RO
				// reattach would obscure that every prior guest transport was torn
				// down. CP retains the desired attachment records, performs the
				// global write lock/repair for RW volumes, then replays exact
				// attachments after the capability fence clears.
				return generation, nil
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
	return "", errors.New("JuiceFS root mount did not become healthy after bounded restart")
}

// juicefsObserveRootMountGeneration is called by the background supervisor.
// A generation switch or two consecutive failed positive health probes retract
// capability first, then attempt exactly one supervised client restart. Any
// uncertain detach/flush leaves the host fenced (v0/null) for an operator or
// clean agent restart; it never reuses old bind mounts over a new FUSE client.
func juicefsObserveRootMountGeneration() {
	c, err := juicefsSupervisorCarrier()
	if err != nil {
		// A rejected carrier is the single most common reason a host silently
		// never advertises JuiceFS, and it used to produce no output at all —
		// not in the agent, not in the units, not in the control plane. The
		// error text names only configuration keys, never their values.
		if !errors.Is(err, errJuiceFSVolumesDisabled) {
			juicefsLogFenceReason("the host carrier was rejected: " + err.Error())
		}
		return
	}
	// This is intentionally before baseline generation initialization. Without
	// it, a restarted agent could set a fresh baseline and advertise v2 while a
	// prior process left a durable required/repairing/ready-but-unacknowledged
	// quota-repair record on disk.
	juicefsRestoreQuotaRecoveryFenceFromDisk()
	generation, generationErr := juicefsMountGenerationProbe(c)
	// Dependency health is NOT read here any more. It still gates capability
	// through juicefsRuntimeHealthy on every heartbeat (juicefsCapabilityForBeat),
	// which is where a slow metadata store or object store belongs: it makes the
	// host ineligible for new work without destroying the work it already has.
	juicefsRootMountState.Lock()
	if juicefsRootMountState.recovering {
		juicefsRootMountState.Unlock()
		return
	}
	if juicefsRootMountState.fenced {
		incidentID := juicefsRootMountState.incidentID
		juicefsRootMountState.Unlock()
		// A required incident is immutable historical evidence.  A restarted
		// root/runtime client must be recorded as a separate current witness,
		// never by rewriting the original incident or its children.  Failure is
		// deliberately silent here: capability remains fenced and an explicit
		// recovery probe will fail closed until a later healthy tick records it.
		if generationErr == nil && incidentID != "" {
			_, _ = juicefsRefreshRootRecoveryCurrentWitness(c, incidentID, generation)
		}
		// The process starts fenced (fail-closed), and this early return used
		// to be unconditional — so on a host that booted with a healthy mount
		// and no outstanding recovery records, NOTHING ever opened the fence.
		// Every other opener (quota repair, git repair, root-recovery ack)
		// requires a pre-existing recovery record, and the recovery branch
		// below is unreachable while fenced. The capability therefore stayed
		// v0 forever and the host was silently unschedulable for JuiceFS work
		// — observed on a live host with a healthy `fuse.juicefs` mount,
		// matching fingerprint, and every other gate green.
		//
		// Opening is still fully fail-closed: this helper re-proves that all
		// quota, git-quota, transport and root-recovery records are
		// acknowledged AND that the runtime is healthy before it clears the
		// bit, so a host with any outstanding fence stays v0 exactly as before.
		juicefsMaybeUnfenceAfterQuotaRepair(c)
		return
	}
	if juicefsRootMountState.generation == "" {
		juicefsRootMountState.Unlock()
		// No baseline: this process has not yet observed a root client, so it has
		// admitted nothing over one and there is no generation to lose. An absent
		// mount here means "not up yet" (fresh host, unit ordering, a filesystem
		// that is not bootstrapped) — not a loss. Treating it as a loss opened a
		// root-recovery incident whose previous generation was fabricated from the
		// agent's own start time; that record could never be acknowledged and
		// fenced the fleet-wide filesystem before it existed. Waiting is
		// fail-closed: capability stays v0 via juicefsRuntimeHealthyUnfenced until
		// a mount is positively healthy.
		//
		// The first observed generation is not adopted blindly either. Persisted
		// attachment and git-writer records from a prior process may pin an older
		// client, and that IS a loss: reconcile exactly as agent start does.
		if generationErr == nil {
			juicefsEstablishRootMountBaseline()
		}
		return
	}
	needsRecovery, recoveryReason := generationErr != nil || generation != juicefsRootMountState.generation, "root mount generation changed"
	if !needsRecovery {
		// Only a positively LOST client may trigger a teardown. `healthy` folds
		// in the metadata/object-store probes and still governs capability, but
		// a slow dependency must never be read as a missing root client.
		// Only consecutive DEFINITIVE losses count. An unknown probe resets the
		// run: a stalled systemctl must never accumulate toward a teardown.
		class, reason := juicefsRootClientLost(c)
		if class != juicefsRootProbeLost {
			juicefsRootMountState.unhealthySuccessive = 0
			if reason != "" {
				log.Printf("[juicefs] root probe class=%s: %s", class, reason)
			}
		} else {
			juicefsRootMountState.unhealthySuccessive++
			log.Printf("[juicefs] root probe class=%s (%d/%d): %s", class, juicefsRootMountState.unhealthySuccessive, juicefsRootLostThreshold, reason)
			if juicefsRootMountState.unhealthySuccessive >= juicefsRootLostThreshold {
				needsRecovery, recoveryReason = true, reason
			}
		}
	}
	if !needsRecovery {
		juicefsRootMountState.Unlock()
		return
	}
	juicefsRootMountState.recovering, juicefsRootMountState.fenced = true, true
	juicefsRootMountState.Unlock()
	// Recovery used to begin in total silence, which is why a live-client fence
	// took a day to trace. Always say what triggered it.
	log.Printf("[juicefs] entering root-mount recovery: %s", recoveryReason)
	juicefsMetricCounters.recovery.Add(1)
	juicefsMetricCounters.mountRecoveryAttempts.Add(1)
	newGeneration, recoverErr := juicefsRecoverRootMount(c)
	juicefsRootMountState.Lock()
	juicefsRootMountState.recovering = false
	if recoverErr == nil && newGeneration != "" {
		juicefsRootMountState.generation, juicefsRootMountState.unhealthySuccessive = newGeneration, 0
		// A root mount is usable but remains intentionally unschedulable until
		// every durable RW quota-recovery fence is receipt-proven ready. This
		// prevents a local client restart from bypassing cross-host writers.
		if juicefsAllQuotaRecoveryFencesAcknowledged() && juicefsAllGitQuotaRecoveryFencesAcknowledged() && juicefsAllRootTransportRecoveriesResolved() && juicefsAllRootRecoveryIncidentsAcknowledged() {
			juicefsRootMountState.fenced = false
			juicefsMetricCounters.mountRecoverySuccesses.Add(1)
			juicefsRootMountState.incidentID = ""
		}
	}
	juicefsRootMountState.Unlock()
}

func juicefsMountSupervisorLoop(ctx context.Context) {
	juicefsObserveRootMountGeneration()
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			juicefsObserveRootMountGeneration()
		}
	}
}

func juicefsCacheHasFreeFloor(c juicefsConfig) bool {
	var st syscall.Statfs_t
	if err := syscall.Statfs(c.CacheDir, &st); err != nil || st.Blocks == 0 {
		return false
	}
	ratio, err := strconv.ParseFloat(c.FreeSpaceRatio, 64)
	if err != nil {
		return false
	}
	return float64(st.Bavail)/float64(st.Blocks) >= ratio
}

func juicefsCapabilityForBeat() (int, string, int, int) {
	c, err := juicefsConfigFromEnv()
	if err != nil || !juicefsRuntimeHealthy(c) {
		return 0, "", 0, 0
	}
	fp, err := juicefsConfigFingerprint(c)
	if err != nil {
		return 0, "", 0, 0
	}
	gitV := 0
	// The Git capability is not inferred from the feature flag alone: a host
	// must have the isolated hidden git-dir/work-tree implementation, a healthy
	// root client and a usable git binary. Any missing part is v0 so CP cannot
	// route a guest-visible workspace to a partial/rolled-back host.
	if juicefsGitRuntimeHealthy(c) {
		gitV = juicefsGitWireVersion
	}
	// A private runtime control socket being reachable proves only that the
	// prototype is installed.  Do not route checkpoint v2 until the complete
	// sealed clone/restart proof suite is an explicit release gate.
	snapshotV := 0
	return juicefsVolumeWireVersion, fp, gitV, snapshotV
}

// juicefsBootstrapCapabilityForBeat proves only that a complete, root-owned
// Development carrier is present for the exact non-secret bootstrap identity.
// It is intentionally available before format/mount so CP can select one
// formatter. It never makes the host attach/scheduler eligible: the normal
// v2 capability stays 0/null until a verified UUID and healthy mount exist.
func juicefsBootstrapCapabilityForBeat() (int, string) {
	if os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" {
		return 0, ""
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return 0, ""
	}
	info, err := os.Stat(c.MetaPasswordFile)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		return 0, ""
	}
	if st, ok := info.Sys().(*syscall.Stat_t); !ok || st.Uid != 0 {
		return 0, ""
	}
	fp, err := juicefsBootstrapFingerprint(c)
	if err != nil {
		return 0, ""
	}
	return juicefsBootstrapWireVersion, fp
}

func addJuiceFSVolumeCapability(body map[string]any) {
	// Protocol support remains visible behind the root incident fence. It is
	// not storage readiness or permission to attach a new writer.
	body["juicefsQuotaHandoffV"] = 1
	v, fp, gitV, snapshotV := juicefsCapabilityForBeat()
	bootstrapV, bootstrapFP := juicefsBootstrapCapabilityForBeat()
	body["juicefsVolumeV"], body["juicefsConfigFingerprint"], body["juicefsStorageIdentityHash"] = v, nil, nil
	body["juicefsGitV"], body["juicefsSnapshotV"] = 0, 0
	body["juicefsBootstrapV"], body["juicefsBootstrapConfigFingerprint"] = bootstrapV, nil
	body["juicefsQuotaRecovery"] = juicefsQuotaRecoveryForBeat()
	body["juicefsRootRecovery"] = juicefsRootRecoveryForBeat()
	body["juicefsRootRecoveryIncident"] = juicefsRootRecoveryIncidentForBeat()
	// Closure proof is independently re-measured by the command handler; this
	// heartbeat capability only says the current host can speak that protocol.
	// It neither proves closure nor admits, creates, or arms a root fence.
	closureV, closure := juicefsTransportClosureCapabilityForBeat()
	body["juicefsTransportClosureV"] = closureV
	if closure == nil {
		// A typed nil map in an interface is not JSON null. Keep v0 carriers
		// unambiguously absent for direct callers as well as wire encoding.
		body["juicefsTransportClosure"] = nil
	} else {
		body["juicefsTransportClosure"] = closure
	}
	body["juicefsGitQuotaRecovery"], body["juicefsGitRecoveryManifestComplete"] = juicefsGitQuotaRecoveryForBeat()
	// Zeroed here and set only on the healthy path below, so every early return
	// withdraws it exactly like the other volume-scoped capabilities.
	body["juicefsUsageBatchV"] = 0
	body["juicefsFileGatewayV"] = 0
	if bootstrapV == juicefsBootstrapWireVersion {
		body["juicefsBootstrapConfigFingerprint"] = bootstrapFP
	}
	if v != juicefsVolumeWireVersion {
		return
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		body["juicefsVolumeV"], body["juicefsConfigFingerprint"], body["juicefsGitV"], body["juicefsSnapshotV"] = 0, nil, 0, 0
		return
	}
	storageHash, err := juicefsStorageIdentityHash(c)
	if err != nil {
		body["juicefsVolumeV"], body["juicefsConfigFingerprint"], body["juicefsGitV"], body["juicefsSnapshotV"] = 0, nil, 0, 0
		return
	}
	body["juicefsConfigFingerprint"], body["juicefsStorageIdentityHash"], body["juicefsGitV"], body["juicefsSnapshotV"] = fp, storageHash, gitV, snapshotV
	// Only on a host whose volume capability is fully proven, and with an escape
	// hatch: an operator can withdraw batching fleet-wide without redeploying a
	// control plane, and the CP falls back to per-volume sampling on the next
	// beat. THE CONTROL PLANE SHIPS FIRST -- an old CP simply strips this field.
	if os.Getenv("PT_JUICEFS_USAGE_BATCH_DISABLED") != "1" {
		body["juicefsUsageBatchV"] = juicefsUsageBatchWireVersion
	}
	body["juicefsFileGatewayV"] = juicefsFileGatewayCapability()
}

type juicefsVolumeMeta struct {
	VolumeID             string `json:"volumeId"`
	OrganizationID       string `json:"organizationId"`
	NamespaceFingerprint string `json:"namespaceFingerprint"`
	QuotaBytes           int64  `json:"quotaBytes"`
	InodeQuota           int64  `json:"inodeQuota"`
	OperationID          string `json:"operationId"`
}

// juicefsVolumeRequest is the safe control-plane evidence required whenever a
// command can land on a different compatible host than create. The host never
// accepts a directory coordinate: it derives the canonical stable-ID path and
// verifies its actual JuiceFS quota before treating a local JSON cache as
// useful evidence.
type juicefsVolumeRequest struct {
	CheckpointProtocolVersion                                   int `json:"checkpointProtocolVersion,omitempty"`
	VolumeID, OrganizationID, NamespaceFingerprint, OperationID string
	QuotaBytes, InodeQuota                                      int64
	VolumeGeneration                                            string
	CheckpointLeaseID                                           string
	// DeleteLeaseID is the durable delete-operation row the control plane
	// created inside the exclusive delete admission transaction, the same
	// place a checkpoint mints CheckpointLeaseID. Its presence is what proves
	// a destructive `volume.juicefs_delete` came through that admission and
	// its volume-row claim, rather than from any other producer of host
	// commands. Deletion refuses to run without it.
	DeleteLeaseID string
}

// juicefsQuotaRepairRequest is dispatched only after the control plane has
// taken the volume write lock and quiesced every RW attachment.  The opaque
// lease binds the repair to that CP fence; it is not a pathname or a storage
// credential and is never exposed in a completion result.
type juicefsQuotaRepairRequest struct {
	juicefsVolumeRequest
	QuotaRepairLeaseID    string `json:"quotaRepairLeaseId"`
	QuotaRepairIncidentID string `json:"quotaRepairIncidentId"`
	RepairOperationID     string `json:"repairOperationId,omitempty"`
}

// juicefsRootRecoveryConservativeInitRequest is the v0-only admission stage
// used when an incident inventory was incomplete.  It does not perform a
// repair and it never guesses a path: it records one CP-fenced canonical
// volume *or* hidden Git project so the normal strict-repair command can
// later prove its exact result.  A conservative all-resource repair set would
// otherwise be non-convergent for a valid resource which was absent from a
// corrupt/legacy local inventory.
type juicefsRootRecoveryConservativeInitRequest struct {
	OperationID, IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration string
	VolumeID, ProjectID, OrganizationID, NamespaceFingerprint                        string
	VolumeGeneration                                                                 string
	QuotaBytes, InodeQuota, ProjectQuotaBytes, ProjectInodeQuota                     int64
	QuotaRepairLeaseID                                                               string
}

func (p *juicefsRootRecoveryConservativeInitRequest) UnmarshalJSON(data []byte) error {
	var raw struct {
		OperationID, IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration string
		VolumeID, ProjectID, OrganizationID, NamespaceFingerprint                        string
		VolumeGeneration                                                                 json.RawMessage `json:"volumeGeneration"`
		QuotaBytes, InodeQuota, ProjectQuotaBytes, ProjectInodeQuota                     int64
		QuotaRepairLeaseID                                                               string
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return err
	}
	*p = juicefsRootRecoveryConservativeInitRequest{
		OperationID: raw.OperationID, IncidentID: raw.IncidentID,
		PreviousRootGeneration: raw.PreviousRootGeneration, RootGeneration: raw.RootGeneration,
		AgentGeneration: raw.AgentGeneration, VolumeID: raw.VolumeID, ProjectID: raw.ProjectID,
		OrganizationID: raw.OrganizationID, NamespaceFingerprint: raw.NamespaceFingerprint,
		VolumeGeneration: generation, QuotaBytes: raw.QuotaBytes, InodeQuota: raw.InodeQuota,
		ProjectQuotaBytes: raw.ProjectQuotaBytes, ProjectInodeQuota: raw.ProjectInodeQuota,
		QuotaRepairLeaseID: raw.QuotaRepairLeaseID,
	}
	return nil
}

func (p juicefsRootRecoveryConservativeInitRequest) isVolume() bool {
	return p.VolumeID != "" && p.ProjectID == ""
}

func (p juicefsRootRecoveryConservativeInitRequest) isProject() bool {
	return p.ProjectID != "" && p.VolumeID == ""
}

func (p juicefsRootRecoveryConservativeInitRequest) validated() error {
	if err := validateJuiceFSIDs(map[string]string{
		"operation_id": p.OperationID, "incident_id": p.IncidentID,
		"organization_id": p.OrganizationID, "quota_repair_lease_id": p.QuotaRepairLeaseID,
	}); err != nil {
		return err
	}
	if p.NamespaceFingerprint == "" || p.PreviousRootGeneration == "" || p.RootGeneration == "" ||
		p.AgentGeneration == "" || juicefsPublicRootGeneration(p.PreviousRootGeneration) == "0" ||
		juicefsPublicRootGeneration(p.RootGeneration) == "0" {
		return errors.New("invalid JuiceFS root recovery conservative-init identity")
	}
	switch {
	case p.isVolume():
		if err := validateSharedID("volume_id", p.VolumeID); err != nil || p.VolumeGeneration == "" ||
			p.QuotaBytes < 1<<30 || p.QuotaBytes%(1<<30) != 0 || p.InodeQuota < 1 ||
			p.ProjectQuotaBytes != 0 || p.ProjectInodeQuota != 0 {
			return errors.New("invalid JuiceFS conservative volume repair identity")
		}
	case p.isProject():
		if err := validateSharedID("project_id", p.ProjectID); err != nil || p.VolumeGeneration != "" ||
			p.QuotaBytes != 0 || p.InodeQuota != 0 ||
			juicefsGitValidateProjectQuota(juicefsGitRequest{ProjectQuotaBytes: p.ProjectQuotaBytes, ProjectInodeQuota: p.ProjectInodeQuota}) != nil {
			return errors.New("invalid JuiceFS conservative Git project repair identity")
		}
	default:
		return errors.New("JuiceFS conservative recovery must identify exactly one resource")
	}
	return nil
}

// juicefsRootRecoveryAckRequest is issued only after CP atomically changed an
// RO attachment from the reported old epoch to a pending fresh epoch. It is
// deliberately separate from quota repair: RO transport loss has no directory
// quota repair side effect, but it still must not be silently forgotten.
type juicefsRootRecoveryAckRequest struct {
	OperationID, IncidentID, AttachmentID, VolumeID, OrganizationID, NamespaceFingerprint, VolumeGeneration string
	PreviousRootGeneration, RootGeneration                                                                  string
	OldAttachEpoch, NewAttachEpoch                                                                          int64
}

// juicefsRootRecoveryAttachRequest is the sole transport-rebuild command
// permitted while a filesystem-wide root-client incident remains fenced.  It
// is deliberately not an alternate spelling of a normal attach: the caller
// must present the incident and the CP's repair lease, and the global incident
// must still be durable and unacknowledged.  The final incident ACK is the
// only operation which can make the root client generally schedulable again.
type juicefsRootRecoveryAttachRequest struct {
	juicefsAttachmentMeta
	IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration string
	QuotaRepairLeaseID                                                  string
}

func (p *juicefsRootRecoveryAttachRequest) UnmarshalJSON(data []byte) error {
	var meta juicefsAttachmentMeta
	if err := json.Unmarshal(data, &meta); err != nil {
		return err
	}
	var raw struct {
		IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration, QuotaRepairLeaseID string
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*p = juicefsRootRecoveryAttachRequest{
		juicefsAttachmentMeta: meta, IncidentID: raw.IncidentID,
		PreviousRootGeneration: raw.PreviousRootGeneration, RootGeneration: raw.RootGeneration,
		AgentGeneration: raw.AgentGeneration, QuotaRepairLeaseID: raw.QuotaRepairLeaseID,
	}
	return nil
}

func (p juicefsRootRecoveryAttachRequest) validated() error {
	if err := validateJuiceFSIDs(map[string]string{
		"operation_id": p.OperationID, "incident_id": p.IncidentID,
		"attachment_id": p.AttachmentID, "volume_id": p.VolumeID,
		"organization_id": p.OrganizationID, "sandbox_id": p.SandboxID,
		"quota_repair_lease_id": p.QuotaRepairLeaseID,
	}); err != nil {
		return err
	}
	if p.NamespaceFingerprint == "" || p.VolumeGeneration == "" || p.AgentGeneration == "" ||
		juicefsPublicRootGeneration(p.PreviousRootGeneration) == "0" ||
		juicefsPublicRootGeneration(p.RootGeneration) == "0" {
		return errors.New("invalid JuiceFS root recovery attachment identity")
	}
	return nil
}

func (p *juicefsRootRecoveryAckRequest) UnmarshalJSON(data []byte) error {
	var raw struct {
		OperationID, IncidentID, AttachmentID, VolumeID, OrganizationID, NamespaceFingerprint string
		VolumeGeneration                                                                      json.RawMessage `json:"volumeGeneration"`
		PreviousRootGeneration, RootGeneration                                                string
		OldAttachEpoch, NewAttachEpoch                                                        int64
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return err
	}
	*p = juicefsRootRecoveryAckRequest{OperationID: raw.OperationID, IncidentID: raw.IncidentID, AttachmentID: raw.AttachmentID, VolumeID: raw.VolumeID, OrganizationID: raw.OrganizationID, NamespaceFingerprint: raw.NamespaceFingerprint, VolumeGeneration: generation, PreviousRootGeneration: raw.PreviousRootGeneration, RootGeneration: raw.RootGeneration, OldAttachEpoch: raw.OldAttachEpoch, NewAttachEpoch: raw.NewAttachEpoch}
	return nil
}

func (p juicefsRootRecoveryAckRequest) validated() error {
	if err := validateJuiceFSIDs(map[string]string{"operation_id": p.OperationID, "incident_id": p.IncidentID, "attachment_id": p.AttachmentID, "volume_id": p.VolumeID, "organization_id": p.OrganizationID}); err != nil {
		return err
	}
	if p.NamespaceFingerprint == "" || p.VolumeGeneration == "" || p.OldAttachEpoch < 1 || p.NewAttachEpoch <= p.OldAttachEpoch || p.NewAttachEpoch > int64(juicefsMetricsMaxCounter) {
		return errors.New("invalid JuiceFS root recovery acknowledgement identity")
	}
	if p.PreviousRootGeneration == "" || p.RootGeneration == "" || p.PreviousRootGeneration == "0" || p.RootGeneration == "0" {
		return errors.New("invalid JuiceFS root recovery generation acknowledgement")
	}
	return nil
}

func (p *juicefsQuotaRepairRequest) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &p.juicefsVolumeRequest); err != nil {
		return err
	}
	var raw struct {
		QuotaRepairLeaseID    string `json:"quotaRepairLeaseId"`
		QuotaRepairIncidentID string `json:"quotaRepairIncidentId"`
		RepairOperationID     string `json:"repairOperationId"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.QuotaRepairLeaseID, p.QuotaRepairIncidentID, p.RepairOperationID = raw.QuotaRepairLeaseID, raw.QuotaRepairIncidentID, raw.RepairOperationID
	return nil
}

func (p juicefsQuotaRepairRequest) validatedAck() error {
	if err := p.validated(); err != nil {
		return err
	}
	if p.RepairOperationID == "" || validateSharedID("repair_operation_id", p.RepairOperationID) != nil || p.RepairOperationID == p.OperationID {
		return errors.New("JuiceFS quota repair acknowledgement requires a distinct repair-stage identity")
	}
	return nil
}

func (p juicefsQuotaRepairRequest) validated() error {
	if err := p.juicefsVolumeRequest.validated(true); err != nil {
		return err
	}
	if p.QuotaRepairLeaseID == "" || validateSharedID("quota_repair_lease_id", p.QuotaRepairLeaseID) != nil || p.QuotaRepairIncidentID == "" || validateSharedID("quota_repair_incident_id", p.QuotaRepairIncidentID) != nil {
		return errors.New("JuiceFS quota repair requires a safe CP write-lock lease")
	}
	return nil
}

func (p *juicefsVolumeRequest) UnmarshalJSON(data []byte) error {
	var raw struct {
		CheckpointProtocolVersion                                                                     int `json:"checkpointProtocolVersion"`
		VolumeID, OrganizationID, NamespaceFingerprint, OperationID, CheckpointLeaseID, DeleteLeaseID string
		QuotaBytes, InodeQuota                                                                        int64
		VolumeGeneration                                                                              json.RawMessage `json:"volumeGeneration"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*p = juicefsVolumeRequest{VolumeID: raw.VolumeID, OrganizationID: raw.OrganizationID, NamespaceFingerprint: raw.NamespaceFingerprint, OperationID: raw.OperationID, CheckpointLeaseID: raw.CheckpointLeaseID, DeleteLeaseID: raw.DeleteLeaseID, QuotaBytes: raw.QuotaBytes, InodeQuota: raw.InodeQuota}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return err
	}
	p.VolumeGeneration = generation
	p.CheckpointProtocolVersion = raw.CheckpointProtocolVersion
	return nil
}

func juicefsCanonicalDecimal(raw json.RawMessage) (string, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return "", nil
	}
	var s string
	if raw[0] == '"' {
		if err := json.Unmarshal(raw, &s); err != nil {
			return "", err
		}
	} else {
		s = string(raw)
	}
	if s == "" {
		return "", nil
	}
	if s == "0" {
		return s, nil
	}
	if strings.HasPrefix(s, "0") {
		return "", errors.New("volumeGeneration must be a canonical decimal")
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return "", errors.New("volumeGeneration must be a canonical decimal")
		}
	}
	return s, nil
}

func (p juicefsVolumeRequest) validated(requireGeneration bool) error {
	if err := validateJuiceFSIDs(map[string]string{"volume_id": p.VolumeID, "organization_id": p.OrganizationID, "operation_id": p.OperationID}); err != nil {
		return err
	}
	if p.QuotaBytes < 1<<30 || p.QuotaBytes%(1<<30) != 0 || p.InodeQuota < 1 {
		return errors.New("JuiceFS request has invalid hard quota evidence")
	}
	if requireGeneration && p.VolumeGeneration == "" {
		return errors.New("JuiceFS request is missing volume generation evidence")
	}
	return nil
}

type juicefsSnapshotRequest struct {
	juicefsVolumeRequest
	SnapshotID       string `json:"snapshotId"`
	SourceGeneration int64  `json:"sourceGeneration"`
}

func (p *juicefsSnapshotRequest) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &p.juicefsVolumeRequest); err != nil {
		return err
	}
	var raw struct {
		SnapshotID       string `json:"snapshotId"`
		SourceGeneration int64  `json:"sourceGeneration"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.SnapshotID, p.SourceGeneration = raw.SnapshotID, raw.SourceGeneration
	return nil
}

type juicefsSnapshotDeleteRequest struct {
	juicefsVolumeRequest
	SnapshotID string `json:"snapshotId"`
}

// A resize may be dispatched to a different compatible host than create.
// `current*` is therefore CP evidence for the *precondition*, not a local
// cache hint: the host reads the canonical live directory quota before it
// mutates it and rejects a stale resize rather than overwriting a newer one.
type juicefsResizeRequest struct {
	juicefsVolumeRequest
	CurrentQuotaBytes int64 `json:"currentQuotaBytes"`
	CurrentInodeQuota int64 `json:"currentInodeQuota"`
}

func (p *juicefsResizeRequest) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &p.juicefsVolumeRequest); err != nil {
		return err
	}
	var raw struct {
		CurrentQuotaBytes int64 `json:"currentQuotaBytes"`
		CurrentInodeQuota int64 `json:"currentInodeQuota"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.CurrentQuotaBytes, p.CurrentInodeQuota = raw.CurrentQuotaBytes, raw.CurrentInodeQuota
	return nil
}

func (p juicefsResizeRequest) validated() error {
	if err := p.juicefsVolumeRequest.validated(true); err != nil {
		return err
	}
	if p.CurrentQuotaBytes < 1<<30 || p.CurrentQuotaBytes%(1<<30) != 0 || p.CurrentInodeQuota < 1 {
		return errors.New("JuiceFS resize is missing current quota fence")
	}
	return nil
}

func (p *juicefsSnapshotDeleteRequest) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &p.juicefsVolumeRequest); err != nil {
		return err
	}
	var raw struct {
		SnapshotID string `json:"snapshotId"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.SnapshotID = raw.SnapshotID
	return nil
}

type juicefsRestoreRequest struct {
	juicefsVolumeRequest
	SourceVolumeID, TargetVolumeID, SnapshotID string
	TargetGeneration                           int64 `json:"targetGeneration"`
	TargetQuotaBytes                           int64 `json:"targetQuotaBytes"`
	TargetInodeQuota                           int64 `json:"targetInodeQuota"`
}

type juicefsDetachRequest struct {
	juicefsVolumeRequest
	AttachmentID, SandboxID, MountPath string
	AttachEpoch                        int64 `json:"attachEpoch"`
}

// juicefsCheckpointQuiesceRequest contains the full immutable export
// identity, including subpath/mode, because checkpoint quiesce must never
// accidentally freeze a later reattachment which reused an attachment ID.
type juicefsCheckpointQuiesceRequest struct {
	juicefsDetachRequest
	Subpath, Mode                  string
	QuiesceOperationID             string `json:"quiesceOperationId,omitempty"`
	RetainedCheckpointCancellation bool   `json:"retainedCheckpointCancellation,omitempty"`
}

func (p *juicefsCheckpointQuiesceRequest) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &p.juicefsDetachRequest); err != nil {
		return err
	}
	var raw struct {
		Subpath                        string `json:"subpath"`
		Mode                           string `json:"mode"`
		QuiesceOperationID             string `json:"quiesceOperationId"`
		RetainedCheckpointCancellation bool   `json:"retainedCheckpointCancellation"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.Subpath, p.Mode = raw.Subpath, raw.Mode
	p.QuiesceOperationID = raw.QuiesceOperationID
	p.RetainedCheckpointCancellation = raw.RetainedCheckpointCancellation
	return nil
}

func (p juicefsCheckpointQuiesceRequest) validated() error {
	if err := p.juicefsDetachRequest.validated(); err != nil {
		return err
	}
	if p.CheckpointLeaseID == "" || validateSharedID("checkpoint_lease_id", p.CheckpointLeaseID) != nil || p.Mode != "rw" || validateSharedSubpath(p.Subpath) != nil {
		return errors.New("invalid JuiceFS checkpoint quiesce identity")
	}
	return nil
}

type juicefsCheckpointQuiesceState struct {
	RuntimeFence         *juicefsRuntimeCheckpointFence `json:"runtimeFence,omitempty"`
	Protocol             string                         `json:"protocol,omitempty"`
	GuestDeleted         bool                           `json:"guestDeleted,omitempty"`
	NoFreeze             bool                           `json:"noFreeze,omitempty"`
	RetainedCancellation bool                           `json:"retainedCancellation,omitempty"`
	OperationID          string                         `json:"operationId"`
	ResumeOperationID    string                         `json:"resumeOperationId,omitempty"`
	CheckpointLeaseID    string                         `json:"checkpointLeaseId"`
	AttachmentID         string                         `json:"attachmentId"`
	VolumeID             string                         `json:"volumeId"`
	OrganizationID       string                         `json:"organizationId"`
	SandboxID            string                         `json:"sandboxId"`
	MountPath            string                         `json:"mountPath"`
	Subpath              string                         `json:"subpath"`
	Mode                 string                         `json:"mode"`
	NamespaceFingerprint string                         `json:"namespaceFingerprint"`
	VolumeGeneration     string                         `json:"volumeGeneration"`
	AttachEpoch          int64                          `json:"attachEpoch"`
	State                string                         `json:"state"`
	UpdatedAt            time.Time                      `json:"updatedAt"`
}

func juicefsCheckpointQuiesceStatePath(attachmentID string) string {
	return juicefsStatePath(juicefsCheckpointQuiesceStateRoot, attachmentID)
}

func readJuiceFSCheckpointQuiesceState(attachmentID string) (juicefsCheckpointQuiesceState, error) {
	var state juicefsCheckpointQuiesceState
	if err := readJuiceFSJSON(juicefsCheckpointQuiesceStatePath(attachmentID), &state); err != nil {
		return juicefsCheckpointQuiesceState{}, err
	}
	if state.AttachmentID != attachmentID || state.OperationID == "" || state.CheckpointLeaseID == "" || state.State == "" {
		return juicefsCheckpointQuiesceState{}, errors.New("invalid JuiceFS checkpoint quiesce state")
	}
	return state, nil
}

func juicefsCheckpointQuiesceIdentityMatches(state juicefsCheckpointQuiesceState, p juicefsCheckpointQuiesceRequest) bool {
	return state.CheckpointLeaseID == p.CheckpointLeaseID &&
		state.AttachmentID == p.AttachmentID && state.VolumeID == p.VolumeID && state.OrganizationID == p.OrganizationID &&
		state.SandboxID == p.SandboxID && state.MountPath == p.MountPath && state.Subpath == p.Subpath && state.Mode == p.Mode &&
		state.NamespaceFingerprint == p.NamespaceFingerprint && state.VolumeGeneration == p.VolumeGeneration && state.AttachEpoch == p.AttachEpoch
}

func juicefsCheckpointQuiesceStateMatches(state juicefsCheckpointQuiesceState, p juicefsCheckpointQuiesceRequest) bool {
	return state.OperationID == p.OperationID && juicefsCheckpointQuiesceIdentityMatches(state, p)
}

func juicefsCheckpointQuiesceStateFor(p juicefsCheckpointQuiesceRequest, state string) juicefsCheckpointQuiesceState {
	return juicefsCheckpointQuiesceState{OperationID: p.OperationID, CheckpointLeaseID: p.CheckpointLeaseID,
		AttachmentID: p.AttachmentID, VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, SandboxID: p.SandboxID,
		MountPath: p.MountPath, Subpath: p.Subpath, Mode: p.Mode, NamespaceFingerprint: p.NamespaceFingerprint,
		VolumeGeneration: p.VolumeGeneration, AttachEpoch: p.AttachEpoch, State: state, UpdatedAt: time.Now().UTC()}
}

func (p *juicefsDetachRequest) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &p.juicefsVolumeRequest); err != nil {
		return err
	}
	var raw struct {
		AttachmentID, SandboxID, MountPath string
		AttachEpoch                        int64 `json:"attachEpoch"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.AttachmentID, p.SandboxID, p.MountPath, p.AttachEpoch = raw.AttachmentID, raw.SandboxID, raw.MountPath, raw.AttachEpoch
	return nil
}

func (p juicefsDetachRequest) validated() error {
	if err := p.juicefsVolumeRequest.validated(true); err != nil {
		return err
	}
	if err := validateJuiceFSIDs(map[string]string{"attachment_id": p.AttachmentID, "sandbox_id": p.SandboxID}); err != nil {
		return err
	}
	if p.AttachEpoch < 1 || p.AttachEpoch > int64(juicefsMetricsMaxCounter) {
		return errors.New("JuiceFS detach epoch is required and must be a safe positive integer")
	}
	return validateSharedMountPath(p.MountPath)
}

func (p *juicefsRestoreRequest) UnmarshalJSON(data []byte) error {
	if err := json.Unmarshal(data, &p.juicefsVolumeRequest); err != nil {
		return err
	}
	var raw struct {
		SourceVolumeID, TargetVolumeID, SnapshotID string
		TargetGeneration                           int64 `json:"targetGeneration"`
		TargetQuotaBytes                           int64 `json:"targetQuotaBytes"`
		TargetInodeQuota                           int64 `json:"targetInodeQuota"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	p.SourceVolumeID, p.TargetVolumeID, p.SnapshotID, p.TargetGeneration, p.TargetQuotaBytes, p.TargetInodeQuota = raw.SourceVolumeID, raw.TargetVolumeID, raw.SnapshotID, raw.TargetGeneration, raw.TargetQuotaBytes, raw.TargetInodeQuota
	return nil
}

type juicefsAttachmentMeta struct {
	AttachmentID         string `json:"attachmentId"`
	VolumeID             string `json:"volumeId"`
	OrganizationID       string `json:"organizationId"`
	SandboxID            string `json:"sandboxId"`
	MountPath            string `json:"mountPath"`
	Subpath              string `json:"subpath"`
	Mode                 string `json:"mode"`
	NamespaceFingerprint string `json:"namespaceFingerprint"`
	QuotaBytes           int64  `json:"quotaBytes"`
	InodeQuota           int64  `json:"inodeQuota"`
	VolumeGeneration     string `json:"volumeGeneration"`
	// AttachEpoch is the CP-owned desired-attachment fence. Every dispatched
	// attach/detach/quiesce has a positive epoch, so an old delayed detach can
	// never affect a newer reattach with the same attachment ID.
	AttachEpoch int64  `json:"attachEpoch,omitempty"`
	OperationID string `json:"operationId"`
	// GitWorkspaceID names the CP-minted Git workspace this attachment exports.
	//
	// A Git worktree is an ordinary RW JuiceFS attachment whose subpath is
	// `workspaces/<id>`, but nothing else creates that directory: the host-side
	// workspace bootstrap only runs once the CP has proof of a live guest
	// export, so an attach that merely opens the subpath can never succeed on a
	// first create. When this field is set, and only then, the attach creates
	// exactly that one CP-derived directory before exporting it. The subpath
	// still has to match, and the directory is still made and opened beneath the
	// authorized volume with openat2 — this widens nothing the guest controls.
	GitWorkspaceID string `json:"gitWorkspaceId,omitempty"`
}

// juicefsAttachmentIdentityMatches deliberately excludes the live directory
// quota. A resize is an independent CP-fenced mutation of the shared live
// quota and remains valid while an existing RW export is attached. Treating
// the old quota cache as attachment identity would make a later detach or
// restart fail closed forever after an allowed online resize. These are the
// immutable export-authority fields: exact tenant/volume generation,
// attachment epoch, guest target, subpath, and requested access mode.
func juicefsAttachmentIdentityMatches(a, b juicefsAttachmentMeta) bool {
	return a.AttachmentID == b.AttachmentID &&
		a.VolumeID == b.VolumeID &&
		a.OrganizationID == b.OrganizationID &&
		a.SandboxID == b.SandboxID &&
		a.MountPath == b.MountPath &&
		a.Subpath == b.Subpath &&
		a.Mode == b.Mode &&
		a.NamespaceFingerprint == b.NamespaceFingerprint &&
		a.VolumeGeneration == b.VolumeGeneration &&
		a.AttachEpoch == b.AttachEpoch &&
		a.GitWorkspaceID == b.GitWorkspaceID
}

// The control-plane DB stores generations numerically, while persisted host
// evidence uses a canonical decimal string. Accept either JSON spelling at the
// trust boundary and reject signs, exponents and non-decimal text.
func (m *juicefsAttachmentMeta) UnmarshalJSON(data []byte) error {
	var raw struct {
		AttachmentID, VolumeID, OrganizationID, SandboxID, MountPath, Subpath, Mode, NamespaceFingerprint, OperationID string
		GitWorkspaceID                                                                                                 string
		QuotaBytes, InodeQuota, AttachEpoch                                                                            int64
		VolumeGeneration                                                                                               json.RawMessage `json:"volumeGeneration"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	// This decoder rebuilds the struct field by field, so anything left out of
	// it is silently dropped rather than rejected. Every field the attachment
	// carries has to be listed here as well as on the struct.
	*m = juicefsAttachmentMeta{AttachmentID: raw.AttachmentID, VolumeID: raw.VolumeID, OrganizationID: raw.OrganizationID, SandboxID: raw.SandboxID, MountPath: raw.MountPath, Subpath: raw.Subpath, Mode: raw.Mode, NamespaceFingerprint: raw.NamespaceFingerprint, QuotaBytes: raw.QuotaBytes, InodeQuota: raw.InodeQuota, AttachEpoch: raw.AttachEpoch, OperationID: raw.OperationID, GitWorkspaceID: raw.GitWorkspaceID}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return err
	}
	m.VolumeGeneration = generation
	return nil
}

type juicefsVolumeMount struct {
	meta           juicefsAttachmentMeta
	export, socket string
	cmd            *exec.Cmd
	epoch          uint64
	generation     uint64
	// rootMountGeneration is captured from /proc/self/mountinfo at export
	// creation.  It lets a restarted agent distinguish an ordinary sandbox
	// stop/start from a replaced JuiceFS FUSE superblock whose quota deltas may
	// need strict repair before RW is reconstructed.
	rootMountGeneration string
	pid                 int
	start               uint64
	scope               string
	// Each spawned generation owns its own Wait completion. done below is
	// only the supervisor lifetime and must never gate attach rollback.
	process         *juicefsVirtiofsProcess
	done            chan struct{}
	stopping        bool
	adoptedWatching bool
	// quiescedForPause is set by quiesceJuiceFSVolumesForPause once this
	// attachment's guest mount, virtio-fs device and daemon have all been taken
	// away in preparation for a memory snapshot. It is what tells the pause
	// rollback which attachments it owns if the snapshot then fails and the
	// guest is resumed.
	quiescedForPause bool
	mu               sync.Mutex
}

// juicefsAttachmentState is host-local desired state, not a control-plane
// record.  It deliberately contains only stable IDs and process identities:
// paths, JuiceFS configuration and credentials are always reconstructed from
// the root-only host configuration.  Generation fences a late transport
// recovery from publishing over a newer attach replay.
type juicefsAttachmentState struct {
	Meta                juicefsAttachmentMeta `json:"meta"`
	Generation          uint64                `json:"generation"`
	VirtiofsPID         int                   `json:"virtiofsPid,omitempty"`
	VirtiofsStart       uint64                `json:"virtiofsStart,omitempty"`
	VirtiofsScope       string                `json:"virtiofsScope,omitempty"`
	RootMountGeneration string                `json:"rootMountGeneration,omitempty"`
	RecoveryState       string                `json:"recoveryState"`
	RecoveryError       string                `json:"recoveryError,omitempty"`
	UpdatedAt           time.Time             `json:"updatedAt"`
}

var juicefsVolumes sync.Map // attachment ID -> *juicefsVolumeMount

// juicefsAttachmentGuard serializes every operation on one attachment ID. The
// guards are reference-counted rather than kept forever: an attachment ID is
// never reused after its detach, so an unreaped map would grow for the life of
// the agent. Counting is what makes the reap safe -- an entry is removed only
// once no caller holds or is waiting on it, so two callers can never end up
// serializing on two different mutexes for the same attachment.
type juicefsAttachmentGuard struct {
	mu   sync.Mutex
	refs int
}

var juicefsAttachmentLocksMu sync.Mutex
var juicefsAttachmentLocks = map[string]*juicefsAttachmentGuard{}

// juicefsAttachmentLock acquires the attachment's lock and returns the release
// function. Every caller must call it exactly once, after which the guard is
// dropped if nobody else wants it.
func juicefsAttachmentLock(id string) func() {
	juicefsAttachmentLocksMu.Lock()
	g := juicefsAttachmentLocks[id]
	if g == nil {
		g = &juicefsAttachmentGuard{}
		juicefsAttachmentLocks[id] = g
	}
	g.refs++
	juicefsAttachmentLocksMu.Unlock()
	g.mu.Lock()
	return func() {
		g.mu.Unlock()
		juicefsAttachmentLocksMu.Lock()
		g.refs--
		if g.refs == 0 && juicefsAttachmentLocks[id] == g {
			delete(juicefsAttachmentLocks, id)
		}
		juicefsAttachmentLocksMu.Unlock()
	}
}

func juicefsStatePath(root, id string) string { return filepath.Join(root, id+".json") }

// writeJuiceFSJSON writes atomically via a unique per-call temp file, never a
// fixed path+".tmp" name. Some callers (e.g. the per-VOLUME cache at
// juicefsVolumeStateRoot/<id>.json) write the same target path from
// concurrent attaches of the same volume while holding only a per-attachment
// lock -- there is no per-volume lock serializing them. A fixed temp name let
// two concurrent writers race one file: the loser's rename failed with "no
// such file or directory" once the winner had already renamed it away
// (observed: 3 of 8 parallel attaches failed). os.CreateTemp gives every
// writer its own file until the final atomic rename, which removes the race
// without requiring a new lock.
func writeJuiceFSJSON(path string, v any) error {
	b, e := json.Marshal(v)
	if e != nil {
		return e
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	if _, err := f.Write(b); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	dirF, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer dirF.Close()
	return dirF.Sync()
}
func readJuiceFSJSON(path string, v any) error {
	b, e := os.ReadFile(path)
	if e != nil {
		return e
	}
	return json.Unmarshal(b, v)
}

// A receipt is a durable, non-secret completion tombstone. It is written only
// after the operation's destructive phase has been verified, so a lost command
// response can be replayed without re-running detach/delete/clone. It contains
// IDs and safe contract fields only — never host paths, metadata coordinates,
// command output, or error text.
type juicefsOperationReceipt struct {
	CheckpointProtocolVersion int    `json:"checkpointProtocolVersion,omitempty"`
	OperationID               string `json:"operationId"`
	Kind                      string `json:"kind"`
	State                     string `json:"state"`
	CommandOp                 string `json:"commandOp"`
	VolumeID                  string `json:"volumeId,omitempty"`
	OrganizationID            string `json:"organizationId,omitempty"`
	AttachmentID              string `json:"attachmentId,omitempty"`
	SnapshotID                string `json:"snapshotId,omitempty"`
	SourceGeneration          int64  `json:"sourceGeneration,omitempty"`
	TargetVolumeID            string `json:"targetVolumeId,omitempty"`
	WorkspaceID               string `json:"workspaceId,omitempty"`
	ProjectID                 string `json:"projectId,omitempty"`
	CheckpointID              string `json:"checkpointId,omitempty"`
	MergeID                   string `json:"mergeId,omitempty"`
	SandboxID                 string `json:"sandboxId,omitempty"`
	// Root-only recovery data for a guest transport. This is never returned in
	// command/status results or sent to the control plane.
	MountPath           string `json:"mountPath,omitempty"`
	Subpath             string `json:"subpath,omitempty"`
	Mode                string `json:"mode,omitempty"`
	Branch              string `json:"branch,omitempty"`
	BaseCommit          string `json:"baseCommit,omitempty"`
	ExpectedHead        string `json:"expectedHead,omitempty"`
	ActorID             string `json:"actorId,omitempty"`
	SourceBranch        string `json:"sourceBranch,omitempty"`
	TargetBranch        string `json:"targetBranch,omitempty"`
	ExpectedTarget      string `json:"expectedTarget,omitempty"`
	Commit              string `json:"commit,omitempty"`
	WorkspaceGeneration string `json:"workspaceGeneration,omitempty"`
	RetainUntil         string `json:"retainUntil,omitempty"`
	Purge               bool   `json:"purge,omitempty"`
	ProjectQuotaBytes   int64  `json:"projectQuotaBytes,omitempty"`
	ProjectInodeQuota   int64  `json:"projectInodeQuota,omitempty"`
	// Restore targets carry their own live hard quota.  It is part of the
	// durable replay identity: accepting the same restore operation with a
	// different target quota after a lost response would silently weaken the
	// restored volume's boundary.
	TargetQuotaBytes                      int64  `json:"targetQuotaBytes,omitempty"`
	TargetInodeQuota                      int64  `json:"targetInodeQuota,omitempty"`
	CurrentQuotaBytes                     int64  `json:"currentQuotaBytes,omitempty"`
	CurrentInodeQuota                     int64  `json:"currentInodeQuota,omitempty"`
	AttachEpoch                           int64  `json:"attachEpoch,omitempty"`
	VolumeGeneration                      string `json:"volumeGeneration,omitempty"`
	NamespaceFingerprint                  string `json:"namespaceFingerprint,omitempty"`
	FilesystemUUID                        string `json:"filesystemUuid,omitempty"`
	LeaseID                               string `json:"leaseId,omitempty"`
	BootstrapFingerprint                  string `json:"bootstrapFingerprint,omitempty"`
	ConfigFingerprint                     string `json:"configFingerprint,omitempty"`
	CheckpointLeaseID                     string `json:"checkpointLeaseId,omitempty"`
	QuiesceOperationID                    string `json:"quiesceOperationId,omitempty"`
	RetainedCheckpointCancellation        bool   `json:"retainedCheckpointCancellation,omitempty"`
	QuotaRepairLeaseID                    string `json:"quotaRepairLeaseId,omitempty"`
	QuotaRepairIncidentID                 string `json:"quotaRepairIncidentId,omitempty"`
	RepairOperationID                     string `json:"repairOperationId,omitempty"`
	PreviousRootGeneration                string `json:"previousRootGeneration,omitempty"`
	RootGeneration                        string `json:"rootGeneration,omitempty"`
	AgentGeneration                       string `json:"agentGeneration,omitempty"`
	QuotaRecoveryManifestComplete         bool   `json:"quotaRecoveryManifestComplete,omitempty"`
	RootTransportRecoveryManifestComplete bool   `json:"rootTransportRecoveryManifestComplete,omitempty"`
	GitQuotaRecoveryManifestComplete      bool   `json:"gitQuotaRecoveryManifestComplete,omitempty"`
	QuotaRecoveryCount                    int64  `json:"quotaRecoveryCount,omitempty"`
	RootTransportRecoveryCount            int64  `json:"rootTransportRecoveryCount,omitempty"`
	GitQuotaRecoveryCount                 int64  `json:"gitQuotaRecoveryCount,omitempty"`
	QuotaRecoveryDigest                   string `json:"quotaRecoveryDigest,omitempty"`
	RootTransportRecoveryDigest           string `json:"rootTransportRecoveryDigest,omitempty"`
	GitQuotaRecoveryDigest                string `json:"gitQuotaRecoveryDigest,omitempty"`
	OldAttachEpoch                        int64  `json:"oldAttachEpoch,omitempty"`
	NewAttachEpoch                        int64  `json:"newAttachEpoch,omitempty"`
	// Resolution is a fixed, non-secret operator taxonomy used only when an
	// interrupted operation cannot be positively reconstructed. It never
	// contains a path, provider output, credential, or arbitrary error text.
	Resolution string         `json:"resolution,omitempty"`
	Result     map[string]any `json:"result,omitempty"`
	// Supersession is a terminal non-success answer for a historical executor
	// that a source-host transport closure has independently retired. It is
	// intentionally separate from Result: the old operation did not succeed
	// merely because a later root owner is healthy.
	Supersession *juicefsOperationSupersession `json:"supersession,omitempty"`
	UpdatedAt    time.Time                     `json:"updatedAt"`
}

type juicefsOperationSupersession struct {
	Reason                  string    `json:"reason"`
	PriorState              string    `json:"priorState"`
	PriorResolution         string    `json:"priorResolution,omitempty"`
	ClosureID               string    `json:"closureId"`
	IncidentID              string    `json:"incidentId"`
	SourceHostID            string    `json:"sourceHostId"`
	RecoveryLeaseID         string    `json:"recoveryLeaseId"`
	NamespaceFingerprint    string    `json:"namespaceFingerprint"`
	FilesystemUUID          string    `json:"filesystemUuid"`
	PreviousRootGeneration  string    `json:"previousRootGeneration"`
	RootGeneration          string    `json:"rootGeneration"`
	AgentGeneration         string    `json:"agentGeneration"`
	SuccessorOperationID    string    `json:"successorOperationId"`
	SuccessorLeaseID        string    `json:"successorLeaseId"`
	SuccessorFilesystemUUID string    `json:"successorFilesystemUuid"`
	SuccessorBootstrapFP    string    `json:"successorBootstrapFingerprint"`
	SuccessorConfigFP       string    `json:"successorConfigFingerprint"`
	ProofDigest             string    `json:"proofDigest"`
	RetiredAt               time.Time `json:"retiredAt"`
}

func juicefsOperationReceiptPath(operationID string) string {
	return juicefsStatePath(juicefsOperationStateRoot, operationID)
}

// Remove the `started` intent for an operation whose handler refused on a
// precondition without touching the filesystem. Only the caller that wrote the
// intent in this same invocation may call this, so nothing else can be relying
// on the receipt; it is at most milliseconds old.
//
// Deliberately narrow: it refuses unless the receipt on disk is still exactly
// the untouched intent for THIS command -- same operation id, same command op,
// state `started`, and carrying no result. A receipt that has advanced past
// `started`, or that belongs to another operation, means something did happen
// and the evidence must survive.
func juicefsRetireUnstartedOperationIntent(commandOp string, payload json.RawMessage) error {
	if juicefsCommandKind(commandOp) == "" {
		return nil
	}
	var raw struct {
		OperationID string `json:"operationId"`
	}
	if err := json.Unmarshal(payload, &raw); err != nil || raw.OperationID == "" {
		return errors.New("JuiceFS operation has no durable operation identity")
	}
	path := juicefsOperationReceiptPath(raw.OperationID)
	var existing juicefsOperationReceipt
	if err := readJuiceFSJSON(path, &existing); err != nil {
		return err
	}
	if existing.OperationID != raw.OperationID || existing.CommandOp != commandOp ||
		existing.State != "started" || existing.Result != nil {
		return errors.New("JuiceFS operation intent is no longer the untouched record this invocation wrote")
	}
	return os.Remove(path)
}

func juicefsCommandKind(commandOp string) string {
	switch commandOp {
	case "volume.juicefs_create":
		return "create"
	case "volume.juicefs_resize":
		return "resize"
	case "volume.juicefs_quota_repair":
		return "quota_repair"
	case "volume.juicefs_quota_repair_ack":
		return "quota_repair"
	case "volume.juicefs_root_recovery_ack":
		return "root_recovery_ack"
	case "volume.juicefs_root_recovery_incident_ack":
		return "root_recovery_incident_ack"
	case "volume.juicefs_root_recovery_conservative_init":
		return "root_recovery_conservative_init"
	case "volume.juicefs_root_recovery_attach":
		return "root_recovery_attach"
	case "volume.juicefs_recovery_attach":
		return "recovery_attach"
	case "volume.juicefs_attach":
		return "attach"
	case "volume.juicefs_detach":
		return "detach"
	case "volume.juicefs_checkpoint_quiesce":
		return "checkpoint_quiesce"
	case "volume.juicefs_checkpoint_resume":
		return "checkpoint_resume"
	case "volume.juicefs_usage":
		return "usage"
	case "volume.juicefs_snapshot":
		return "checkpoint"
	case "volume.juicefs_snapshot_delete":
		return "snapshot_delete"
	case "volume.juicefs_restore":
		return "restore"
	case "volume.juicefs_delete":
		return "delete"
	case "volume.juicefs_bootstrap":
		return "bootstrap"
	case "volume.juicefs_join":
		return "join"
	case "volume.juicefs_git_workspace_create":
		return "git_workspace_create"
	case "volume.juicefs_git_checkpoint":
		return "git_checkpoint"
	case "volume.juicefs_git_restore":
		return "git_restore"
	case "volume.juicefs_git_workspace_delete":
		return "git_workspace_delete"
	case "volume.juicefs_git_merge":
		return "git_merge"
	case "volume.juicefs_git_project_usage":
		return "git_project_usage"
	case "volume.juicefs_git_project_quota_repair", "volume.juicefs_git_project_quota_repair_ack":
		return "git_project_quota_repair"
	case "volume.juicefs_git_project_delete":
		return "git_project_delete"
	case "volume.juicefs_quiesce":
		return "quiesce"
	default:
		return ""
	}
}

// Attach epochs fence a durable attachment identity, not merely the attach
// command. A delayed detach/quiesce from an older desired state must never be
// able to remove a later re-attach that happens to reuse the attachment ID.
func juicefsCommandRequiresAttachEpoch(commandOp string) bool {
	switch commandOp {
	case "volume.juicefs_attach", "volume.juicefs_root_recovery_attach", "volume.juicefs_recovery_attach", "volume.juicefs_detach", "volume.juicefs_quiesce", "volume.juicefs_checkpoint_quiesce", "volume.juicefs_checkpoint_resume":
		return true
	default:
		return false
	}
}

func juicefsResultAttachEpoch(result map[string]any) (int64, bool) {
	v, ok := result["attachEpoch"]
	if !ok {
		return 0, false
	}
	switch epoch := v.(type) {
	case int:
		return int64(epoch), true
	case int64:
		return epoch, true
	case float64:
		if epoch == float64(int64(epoch)) {
			return int64(epoch), true
		}
	}
	return 0, false
}

func juicefsWriteOperationReceipt(r juicefsOperationReceipt) error {
	if r.OperationID == "" || r.Kind == "" || r.CommandOp == "" || r.State != "succeeded" || r.Result == nil {
		return errors.New("invalid JuiceFS completion receipt")
	}
	r.UpdatedAt = time.Now().UTC()
	juicefsOperationReceiptMu.Lock()
	defer juicefsOperationReceiptMu.Unlock()
	path := juicefsOperationReceiptPath(r.OperationID)
	var existing juicefsOperationReceipt
	if err := readJuiceFSJSON(path, &existing); err == nil {
		if existing.CheckpointProtocolVersion != r.CheckpointProtocolVersion {
			return errors.New("JuiceFS completion checkpoint protocol differs from original intent")
		}
		if existing.RetainedCheckpointCancellation != r.RetainedCheckpointCancellation {
			return errors.New("JuiceFS completion retained checkpoint cancellation differs from original intent")
		}
		if existing.OperationID == r.OperationID && existing.Kind == r.Kind && existing.CommandOp == r.CommandOp && existing.State == "succeeded" && existing.VolumeID == r.VolumeID && existing.OrganizationID == r.OrganizationID && existing.AttachmentID == r.AttachmentID && existing.SnapshotID == r.SnapshotID && existing.SourceGeneration == r.SourceGeneration && existing.TargetVolumeID == r.TargetVolumeID && existing.WorkspaceID == r.WorkspaceID && existing.ProjectID == r.ProjectID && existing.CheckpointID == r.CheckpointID && existing.MergeID == r.MergeID && existing.SandboxID == r.SandboxID && existing.MountPath == r.MountPath && existing.Subpath == r.Subpath && existing.Mode == r.Mode && existing.Branch == r.Branch && existing.BaseCommit == r.BaseCommit && existing.ExpectedHead == r.ExpectedHead && existing.ActorID == r.ActorID && existing.SourceBranch == r.SourceBranch && existing.TargetBranch == r.TargetBranch && existing.ExpectedTarget == r.ExpectedTarget && existing.Commit == r.Commit && existing.WorkspaceGeneration == r.WorkspaceGeneration && existing.RetainUntil == r.RetainUntil && existing.Purge == r.Purge && existing.ProjectQuotaBytes == r.ProjectQuotaBytes && existing.ProjectInodeQuota == r.ProjectInodeQuota && existing.TargetQuotaBytes == r.TargetQuotaBytes && existing.TargetInodeQuota == r.TargetInodeQuota && existing.CurrentQuotaBytes == r.CurrentQuotaBytes && existing.CurrentInodeQuota == r.CurrentInodeQuota && existing.AttachEpoch == r.AttachEpoch && existing.VolumeGeneration == r.VolumeGeneration && existing.NamespaceFingerprint == r.NamespaceFingerprint && existing.FilesystemUUID == r.FilesystemUUID && existing.LeaseID == r.LeaseID && existing.BootstrapFingerprint == r.BootstrapFingerprint && existing.ConfigFingerprint == r.ConfigFingerprint && existing.CheckpointLeaseID == r.CheckpointLeaseID && existing.QuiesceOperationID == r.QuiesceOperationID && existing.QuotaRepairLeaseID == r.QuotaRepairLeaseID && existing.QuotaRepairIncidentID == r.QuotaRepairIncidentID && existing.RepairOperationID == r.RepairOperationID && existing.PreviousRootGeneration == r.PreviousRootGeneration && existing.RootGeneration == r.RootGeneration && existing.AgentGeneration == r.AgentGeneration && existing.QuotaRecoveryManifestComplete == r.QuotaRecoveryManifestComplete && existing.RootTransportRecoveryManifestComplete == r.RootTransportRecoveryManifestComplete && existing.GitQuotaRecoveryManifestComplete == r.GitQuotaRecoveryManifestComplete && existing.QuotaRecoveryCount == r.QuotaRecoveryCount && existing.RootTransportRecoveryCount == r.RootTransportRecoveryCount && existing.GitQuotaRecoveryCount == r.GitQuotaRecoveryCount && existing.QuotaRecoveryDigest == r.QuotaRecoveryDigest && existing.RootTransportRecoveryDigest == r.RootTransportRecoveryDigest && existing.GitQuotaRecoveryDigest == r.GitQuotaRecoveryDigest && existing.OldAttachEpoch == r.OldAttachEpoch && existing.NewAttachEpoch == r.NewAttachEpoch {
			return nil
		}
		if existing.OperationID != r.OperationID || existing.Kind != r.Kind || existing.CommandOp != r.CommandOp || existing.VolumeID != r.VolumeID || existing.OrganizationID != r.OrganizationID || existing.AttachmentID != r.AttachmentID || existing.SnapshotID != r.SnapshotID || existing.SourceGeneration != r.SourceGeneration || existing.TargetVolumeID != r.TargetVolumeID || existing.WorkspaceID != r.WorkspaceID || existing.ProjectID != r.ProjectID || existing.CheckpointID != r.CheckpointID || existing.MergeID != r.MergeID || existing.SandboxID != r.SandboxID || existing.MountPath != r.MountPath || existing.Subpath != r.Subpath || existing.Mode != r.Mode || existing.Branch != r.Branch || existing.BaseCommit != r.BaseCommit || existing.ExpectedHead != r.ExpectedHead || existing.ActorID != r.ActorID || existing.SourceBranch != r.SourceBranch || existing.TargetBranch != r.TargetBranch || existing.ExpectedTarget != r.ExpectedTarget || existing.Commit != r.Commit || existing.WorkspaceGeneration != r.WorkspaceGeneration || existing.RetainUntil != r.RetainUntil || existing.Purge != r.Purge || existing.ProjectQuotaBytes != r.ProjectQuotaBytes || existing.ProjectInodeQuota != r.ProjectInodeQuota || existing.TargetQuotaBytes != r.TargetQuotaBytes || existing.TargetInodeQuota != r.TargetInodeQuota || existing.CurrentQuotaBytes != r.CurrentQuotaBytes || existing.CurrentInodeQuota != r.CurrentInodeQuota || existing.AttachEpoch != r.AttachEpoch || existing.VolumeGeneration != r.VolumeGeneration || existing.NamespaceFingerprint != r.NamespaceFingerprint || existing.FilesystemUUID != r.FilesystemUUID || existing.LeaseID != r.LeaseID || existing.BootstrapFingerprint != r.BootstrapFingerprint || existing.ConfigFingerprint != r.ConfigFingerprint || existing.CheckpointLeaseID != r.CheckpointLeaseID || existing.QuiesceOperationID != r.QuiesceOperationID || existing.QuotaRepairLeaseID != r.QuotaRepairLeaseID || existing.QuotaRepairIncidentID != r.QuotaRepairIncidentID || existing.RepairOperationID != r.RepairOperationID || existing.PreviousRootGeneration != r.PreviousRootGeneration || existing.RootGeneration != r.RootGeneration || existing.AgentGeneration != r.AgentGeneration || existing.QuotaRecoveryManifestComplete != r.QuotaRecoveryManifestComplete || existing.RootTransportRecoveryManifestComplete != r.RootTransportRecoveryManifestComplete || existing.GitQuotaRecoveryManifestComplete != r.GitQuotaRecoveryManifestComplete || existing.QuotaRecoveryCount != r.QuotaRecoveryCount || existing.RootTransportRecoveryCount != r.RootTransportRecoveryCount || existing.GitQuotaRecoveryCount != r.GitQuotaRecoveryCount || existing.QuotaRecoveryDigest != r.QuotaRecoveryDigest || existing.RootTransportRecoveryDigest != r.RootTransportRecoveryDigest || existing.GitQuotaRecoveryDigest != r.GitQuotaRecoveryDigest || existing.OldAttachEpoch != r.OldAttachEpoch || existing.NewAttachEpoch != r.NewAttachEpoch || (existing.State != "started" && existing.State != "manual_required") {
			return errors.New("JuiceFS operation receipt conflicts with replay identity")
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	return writeJuiceFSJSON(path, r)
}

func juicefsPersistOperationIntent(commandOp string, payload json.RawMessage) error {
	kind := juicefsCommandKind(commandOp)
	if kind == "" {
		return nil
	}
	var raw struct {
		CheckpointProtocolVersion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              int `json:"checkpointProtocolVersion"`
		OperationID, VolumeID, OrganizationID, AttachmentID, SnapshotID, TargetVolumeID, WorkspaceID, ProjectID, CheckpointID, MergeID, SandboxID, MountPath, Subpath, Mode, Branch, BaseCommit, ExpectedHead, ActorID, SourceBranch, TargetBranch, ExpectedTarget, Commit, WorkspaceGeneration, RetainUntil, NamespaceFingerprint, FilesystemUUID, LeaseID, BootstrapFingerprint, ConfigFingerprint, CheckpointLeaseID, QuiesceOperationID, QuotaRepairLeaseID, QuotaRepairIncidentID, RepairOperationID, IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration string
		Purge, RetainedCheckpointCancellation, QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete                                                                                                                                                                                                                                                                                                                                                                                                                          bool
		QuotaRecoveryCount, RootTransportRecoveryCount, GitQuotaRecoveryCount                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  int64
		QuotaRecoveryDigest, RootTransportRecoveryDigest, GitQuotaRecoveryDigest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               string
		QuotaBytes, InodeQuota, ProjectQuotaBytes, ProjectInodeQuota, TargetQuotaBytes, TargetInodeQuota, CurrentQuotaBytes, CurrentInodeQuota, AttachEpoch, OldAttachEpoch, NewAttachEpoch, SourceGeneration                                                                                                                                                                                                                                                                                                                                                                  int64
		VolumeGeneration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       json.RawMessage `json:"volumeGeneration"`
	}
	if err := json.Unmarshal(payload, &raw); err != nil || raw.OperationID == "" {
		return errors.New("JuiceFS operation has no durable operation identity")
	}
	if juicefsGitCommandMutates(commandOp) {
		if err := juicefsGitRecordRootWriterIntent(juicefsGitRequest{ProjectID: raw.ProjectID, OrganizationID: raw.OrganizationID, NamespaceFingerprint: raw.NamespaceFingerprint, ProjectQuotaBytes: raw.ProjectQuotaBytes, ProjectInodeQuota: raw.ProjectInodeQuota}); err != nil {
			return errors.New("JuiceFS Git root writer intent cannot be persisted")
		}
	}
	if juicefsCommandRequiresAttachEpoch(commandOp) && (raw.AttachEpoch < 1 || raw.AttachEpoch > int64(juicefsMetricsMaxCounter)) {
		return errors.New("JuiceFS attachment operation has no safe positive attach epoch")
	}
	if juicefsCommandRequiresAttachEpoch(commandOp) {
		raw.Commit = raw.MountPath // local receipt only; never included in status/result
	}
	if commandOp == "volume.juicefs_root_recovery_ack" {
		raw.QuotaRepairIncidentID, raw.AttachEpoch = raw.IncidentID, raw.OldAttachEpoch
	}
	if commandOp == "volume.juicefs_root_recovery_attach" || commandOp == "volume.juicefs_recovery_attach" {
		raw.QuotaRepairIncidentID = raw.IncidentID
	}
	if commandOp == "volume.juicefs_root_recovery_incident_ack" || commandOp == "volume.juicefs_root_recovery_conservative_init" {
		raw.QuotaRepairIncidentID = raw.IncidentID
		if commandOp == "volume.juicefs_root_recovery_incident_ack" {
			raw.VolumeGeneration = json.RawMessage(`0`)
		}
	}
	if !strings.HasPrefix(commandOp, "volume.juicefs_git_") && raw.ProjectQuotaBytes == 0 && raw.ProjectInodeQuota == 0 {
		raw.ProjectQuotaBytes, raw.ProjectInodeQuota = raw.QuotaBytes, raw.InodeQuota
	}
	if (commandOp == "volume.juicefs_git_project_quota_repair" || commandOp == "volume.juicefs_git_project_quota_repair_ack") && len(raw.VolumeGeneration) == 0 {
		raw.VolumeGeneration = json.RawMessage(`0`)
	}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return err
	}
	path := juicefsOperationReceiptPath(raw.OperationID)
	var existing juicefsOperationReceipt
	if err := readJuiceFSJSON(path, &existing); err == nil {
		if existing.CheckpointProtocolVersion != raw.CheckpointProtocolVersion {
			return errors.New("JuiceFS checkpoint protocol differs from durable intent")
		}
		if existing.RetainedCheckpointCancellation != raw.RetainedCheckpointCancellation {
			return errors.New("JuiceFS retained checkpoint cancellation differs from durable intent")
		}
		if existing.Kind == kind && existing.CommandOp == commandOp && existing.State == "started" && existing.VolumeID == raw.VolumeID && existing.OrganizationID == raw.OrganizationID && existing.AttachmentID == raw.AttachmentID && existing.SnapshotID == raw.SnapshotID && existing.SourceGeneration == raw.SourceGeneration && existing.TargetVolumeID == raw.TargetVolumeID && existing.WorkspaceID == raw.WorkspaceID && existing.ProjectID == raw.ProjectID && existing.CheckpointID == raw.CheckpointID && existing.MergeID == raw.MergeID && existing.SandboxID == raw.SandboxID && existing.MountPath == raw.MountPath && existing.Subpath == raw.Subpath && existing.Mode == raw.Mode && existing.Branch == raw.Branch && existing.BaseCommit == raw.BaseCommit && existing.ExpectedHead == raw.ExpectedHead && existing.ActorID == raw.ActorID && existing.SourceBranch == raw.SourceBranch && existing.TargetBranch == raw.TargetBranch && existing.ExpectedTarget == raw.ExpectedTarget && existing.Commit == raw.Commit && existing.WorkspaceGeneration == raw.WorkspaceGeneration && existing.RetainUntil == raw.RetainUntil && existing.Purge == raw.Purge && existing.ProjectQuotaBytes == raw.ProjectQuotaBytes && existing.ProjectInodeQuota == raw.ProjectInodeQuota && existing.TargetQuotaBytes == raw.TargetQuotaBytes && existing.TargetInodeQuota == raw.TargetInodeQuota && existing.CurrentQuotaBytes == raw.CurrentQuotaBytes && existing.CurrentInodeQuota == raw.CurrentInodeQuota && existing.AttachEpoch == raw.AttachEpoch && existing.VolumeGeneration == generation && existing.NamespaceFingerprint == raw.NamespaceFingerprint && existing.FilesystemUUID == raw.FilesystemUUID && existing.LeaseID == raw.LeaseID && existing.BootstrapFingerprint == raw.BootstrapFingerprint && existing.ConfigFingerprint == raw.ConfigFingerprint && existing.CheckpointLeaseID == raw.CheckpointLeaseID && existing.QuiesceOperationID == raw.QuiesceOperationID && existing.QuotaRepairLeaseID == raw.QuotaRepairLeaseID && existing.QuotaRepairIncidentID == raw.QuotaRepairIncidentID && existing.RepairOperationID == raw.RepairOperationID && existing.PreviousRootGeneration == raw.PreviousRootGeneration && existing.RootGeneration == raw.RootGeneration && existing.AgentGeneration == raw.AgentGeneration && existing.QuotaRecoveryManifestComplete == raw.QuotaRecoveryManifestComplete && existing.RootTransportRecoveryManifestComplete == raw.RootTransportRecoveryManifestComplete && existing.GitQuotaRecoveryManifestComplete == raw.GitQuotaRecoveryManifestComplete && existing.QuotaRecoveryCount == raw.QuotaRecoveryCount && existing.RootTransportRecoveryCount == raw.RootTransportRecoveryCount && existing.GitQuotaRecoveryCount == raw.GitQuotaRecoveryCount && existing.QuotaRecoveryDigest == raw.QuotaRecoveryDigest && existing.RootTransportRecoveryDigest == raw.RootTransportRecoveryDigest && existing.GitQuotaRecoveryDigest == raw.GitQuotaRecoveryDigest && existing.OldAttachEpoch == raw.OldAttachEpoch && existing.NewAttachEpoch == raw.NewAttachEpoch {
			return nil
		}
		return errors.New("JuiceFS operation intent conflicts with durable replay identity")
	} else if !os.IsNotExist(err) {
		return err
	}
	return writeJuiceFSJSON(path, juicefsOperationReceipt{CheckpointProtocolVersion: raw.CheckpointProtocolVersion, RetainedCheckpointCancellation: raw.RetainedCheckpointCancellation, OperationID: raw.OperationID, Kind: kind, State: "started", CommandOp: commandOp, VolumeID: raw.VolumeID, OrganizationID: raw.OrganizationID, AttachmentID: raw.AttachmentID, SnapshotID: raw.SnapshotID, SourceGeneration: raw.SourceGeneration, TargetVolumeID: raw.TargetVolumeID, WorkspaceID: raw.WorkspaceID, ProjectID: raw.ProjectID, CheckpointID: raw.CheckpointID, MergeID: raw.MergeID, SandboxID: raw.SandboxID, MountPath: raw.MountPath, Subpath: raw.Subpath, Mode: raw.Mode, Branch: raw.Branch, BaseCommit: raw.BaseCommit, ExpectedHead: raw.ExpectedHead, ActorID: raw.ActorID, SourceBranch: raw.SourceBranch, TargetBranch: raw.TargetBranch, ExpectedTarget: raw.ExpectedTarget, Commit: raw.Commit, WorkspaceGeneration: raw.WorkspaceGeneration, RetainUntil: raw.RetainUntil, Purge: raw.Purge, ProjectQuotaBytes: raw.ProjectQuotaBytes, ProjectInodeQuota: raw.ProjectInodeQuota, TargetQuotaBytes: raw.TargetQuotaBytes, TargetInodeQuota: raw.TargetInodeQuota, CurrentQuotaBytes: raw.CurrentQuotaBytes, CurrentInodeQuota: raw.CurrentInodeQuota, AttachEpoch: raw.AttachEpoch, VolumeGeneration: generation, NamespaceFingerprint: raw.NamespaceFingerprint, FilesystemUUID: raw.FilesystemUUID, LeaseID: raw.LeaseID, BootstrapFingerprint: raw.BootstrapFingerprint, ConfigFingerprint: raw.ConfigFingerprint, CheckpointLeaseID: raw.CheckpointLeaseID, QuiesceOperationID: raw.QuiesceOperationID, QuotaRepairLeaseID: raw.QuotaRepairLeaseID, QuotaRepairIncidentID: raw.QuotaRepairIncidentID, RepairOperationID: raw.RepairOperationID, PreviousRootGeneration: raw.PreviousRootGeneration, RootGeneration: raw.RootGeneration, AgentGeneration: raw.AgentGeneration, QuotaRecoveryManifestComplete: raw.QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete: raw.RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete: raw.GitQuotaRecoveryManifestComplete, QuotaRecoveryCount: raw.QuotaRecoveryCount, RootTransportRecoveryCount: raw.RootTransportRecoveryCount, GitQuotaRecoveryCount: raw.GitQuotaRecoveryCount, QuotaRecoveryDigest: raw.QuotaRecoveryDigest, RootTransportRecoveryDigest: raw.RootTransportRecoveryDigest, GitQuotaRecoveryDigest: raw.GitQuotaRecoveryDigest, OldAttachEpoch: raw.OldAttachEpoch, NewAttachEpoch: raw.NewAttachEpoch, UpdatedAt: time.Now().UTC()})
}

func juicefsReadOperationReceipt(operationID string) (juicefsOperationReceipt, error) {
	receipt, err := juicefsReadOperationReplayReceipt(operationID)
	if err != nil {
		return juicefsOperationReceipt{}, err
	}
	if receipt.State != "succeeded" || receipt.Result == nil {
		return juicefsOperationReceipt{}, errors.New("invalid JuiceFS operation receipt")
	}
	return receipt, nil
}

// juicefsReadOperationReplayReceipt reads every durable state that an exact
// command redelivery may encounter.  In particular, a process restart can
// leave a valid immutable intent at `started` after the filesystem mutation
// completed but before its receipt fsync.  Callers must recover or fence that
// receipt; they must never treat it as absent and enter the mutating handler.
func juicefsReadOperationReplayReceipt(operationID string) (juicefsOperationReceipt, error) {
	if err := validateSharedID("operation_id", operationID); err != nil {
		return juicefsOperationReceipt{}, err
	}
	var receipt juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(operationID), &receipt); err != nil {
		return juicefsOperationReceipt{}, err
	}
	if err := juicefsOperationReceiptStateValid(receipt, operationID); err != nil {
		return juicefsOperationReceipt{}, err
	}
	return receipt, nil
}

// juicefsOperationReceiptStateValid validates only the durable receipt shape.
// It is deliberately pure: callers provide the already-read receipt and the
// operation ID encoded by the filename so inventory can validate the exact
// bytes it is hashing without performing a second read or status replay.
func juicefsOperationReceiptStateValid(receipt juicefsOperationReceipt, expectedOperationID string) error {
	if err := validateSharedID("operation_id", expectedOperationID); err != nil || receipt.OperationID != expectedOperationID || receipt.Kind == "" || receipt.CommandOp == "" {
		return errors.New("invalid JuiceFS operation receipt")
	}
	switch receipt.State {
	case "started":
		if receipt.Result != nil {
			return errors.New("invalid JuiceFS started operation receipt")
		}
	case "succeeded":
		if receipt.Result == nil {
			return errors.New("invalid JuiceFS completion receipt")
		}
	case "manual_required":
		if receipt.Result != nil || receipt.Resolution == "" {
			return errors.New("invalid JuiceFS manual recovery receipt")
		}
	case "cancelled":
		if !juicefsCancelledCreateReceiptValid(receipt) {
			return errors.New("invalid JuiceFS create cancellation receipt")
		}
	case "superseded":
		if !juicefsSupersededReceiptValid(receipt) {
			return errors.New("invalid JuiceFS historical supersession receipt")
		}
	default:
		return errors.New("invalid JuiceFS operation receipt state")
	}
	return nil
}

// juicefsSupersededReceiptValid is deliberately narrow. A closure may retire
// only an incomplete root-establishment executor or an attachment already
// proved terminal by its exact attachment journal. It never transforms an
// arbitrary old operation into an absence claim.
func juicefsSupersededReceiptValid(r juicefsOperationReceipt) bool {
	s := r.Supersession
	if s == nil || r.Result != nil || r.Resolution != "closure_historical_executor" ||
		s.Reason != "source_transport_closure" || s.RetiredAt.IsZero() ||
		(s.PriorState != "started" && s.PriorState != "manual_required") ||
		(s.PriorState == "started" && s.PriorResolution != "") ||
		(s.PriorState == "manual_required" && s.PriorResolution == "") {
		return false
	}
	if validateJuiceFSIDs(map[string]string{
		"closure_id": s.ClosureID, "incident_id": s.IncidentID,
		"source_host_id": s.SourceHostID, "recovery_lease_id": s.RecoveryLeaseID,
		"namespace_fingerprint": s.NamespaceFingerprint, "filesystem_uuid": s.FilesystemUUID,
		"previous_root_generation": s.PreviousRootGeneration, "root_generation": s.RootGeneration, "agent_generation": s.AgentGeneration,
		"successor_operation_id": s.SuccessorOperationID,
		"successor_lease_id":     s.SuccessorLeaseID,
	}) != nil || !juicefsRuntimeHex64(s.SuccessorBootstrapFP) ||
		!juicefsRuntimeHex64(s.SuccessorConfigFP) || !juicefsRuntimeHex64(s.ProofDigest) ||
		s.SuccessorFilesystemUUID == "" {
		return false
	}
	switch r.CommandOp {
	case "volume.juicefs_bootstrap":
		return r.Kind == "bootstrap" && r.BootstrapFingerprint != ""
	case "volume.juicefs_join":
		return r.Kind == "join" && r.BootstrapFingerprint != "" && r.FilesystemUUID != ""
	case "volume.juicefs_attach":
		return r.Kind == "attach" && r.AttachmentID != "" && r.AttachEpoch > 0 && r.VolumeGeneration != "" && r.NamespaceFingerprint != ""
	default:
		return false
	}
}

func juicefsManualResolution(commandOp string) string {
	switch commandOp {
	case "volume.juicefs_bootstrap", "volume.juicefs_join":
		return "bootstrap_identity"
	case "volume.juicefs_attach", "volume.juicefs_root_recovery_attach", "volume.juicefs_recovery_attach", "volume.juicefs_detach", "volume.juicefs_quiesce", "volume.juicefs_checkpoint_quiesce", "volume.juicefs_checkpoint_resume":
		return "attachment_transport"
	case "volume.juicefs_git_workspace_create", "volume.juicefs_git_checkpoint", "volume.juicefs_git_restore", "volume.juicefs_git_workspace_delete", "volume.juicefs_git_merge", "volume.juicefs_git_project_usage", "volume.juicefs_git_project_delete":
		return "git_workspace"
	case "volume.juicefs_usage":
		return "usage_evidence"
	default:
		return "namespace_mutation"
	}
}

// juicefsMarkOperationManualRequired is the terminal host-side answer for an
// interrupted mutation that cannot be proven complete and cannot safely be
// retried from a status lookup. The full immutable request identity remains in
// the root-only receipt, but the CP receives only the bounded taxonomy and
// retains every quota/attachment/checkpoint fence for explicit recovery.
func juicefsMarkOperationManualRequired(r juicefsOperationReceipt) error {
	if r.State != "started" || r.OperationID == "" || r.Kind == "" || r.CommandOp == "" {
		return errors.New("JuiceFS operation cannot be placed in manual recovery")
	}
	juicefsOperationReceiptMu.Lock()
	defer juicefsOperationReceiptMu.Unlock()
	var current juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), &current); err != nil {
		return err
	}
	if current.OperationID != r.OperationID || current.Kind != r.Kind || current.CommandOp != r.CommandOp {
		return errors.New("JuiceFS operation recovery receipt conflicts with identity")
	}
	if current.State == "succeeded" {
		return errJuiceFSOperationAlreadyResolved
	}
	if current.State != "started" {
		return errors.New("JuiceFS operation is no longer eligible for manual recovery")
	}
	r = current
	r.State, r.Result, r.Resolution, r.UpdatedAt = "manual_required", nil, juicefsManualResolution(r.CommandOp), time.Now().UTC()
	return writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r)
}

func juicefsOperationStatus(operationID string) (map[string]any, error) {
	if err := validateSharedID("operation_id", operationID); err != nil {
		return nil, err
	}
	// With automatic effect discovery explicitly enabled, run it before every
	// other status fast path. Probe and quota-handoff receipts share arbitrary
	// operation IDs too; letting either return first would bypass the v1
	// collision check below. The default-off path retains their legacy order.
	if juicefsCheckpointAbortStatusAutomaticDiscovery {
		if result, found, err := juicefsRuntimeRecoverAbortStatusForOperation(operationID); found || err != nil {
			return result, err
		}
	}
	if result, err := juicefsRuntimeRecoverProbeStatus(operationID); err == nil {
		return result, nil
	}
	// Runtime recovery abort has its own receipt because it intentionally has
	// no generic operation reconstructor that could execute the abort on status.
	// Missing v1 receipts need bounded effect discovery; keep that potentially
	// availability-reducing scan behind the explicit host-side gate until shared
	// operation IDs gain a durable kind index. Existing abort receipts still use
	// the strict abort status path regardless of the gate.
	if !juicefsCheckpointAbortStatusAutomaticDiscovery {
		if info, err := os.Lstat(juicefsRuntimeRecoverAbortReceiptPath(operationID)); err == nil {
			// Exact-path abort evidence is never allowed to fall through generic
			// reconstruction, even while the broader v1 directory scan is disabled.
			if !info.Mode().IsRegular() {
				return nil, errors.New("JuiceFS runtime recovery abort receipt is unavailable")
			}
			return juicefsRuntimeRecoverAbortStatus(operationID)
		} else if !os.IsNotExist(err) {
			return nil, errors.New("JuiceFS runtime recovery abort receipt is unavailable")
		}
	}
	if status, found, err := juicefsQuotaHandoffStatus(operationID); found {
		return status, err
	}
	var r juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(operationID), &r); err != nil || r.OperationID != operationID || r.Kind == "" || r.CommandOp == "" {
		return nil, errors.New("JuiceFS operation receipt is unavailable")
	}
	if r.State == "superseded" && !juicefsSupersededReceiptValid(r) {
		return nil, errors.New("JuiceFS historical supersession receipt is unavailable")
	}
	if err := juicefsQuotaLeaseNotRetired(r.VolumeID, r.QuotaRepairLeaseID); err != nil {
		return nil, err
	}
	if r.State == "started" {
		// A completion receipt can lose only its final local fsync after the
		// remote side effect has already happened. Status is the convergence
		// path: rebuild a safe result from authoritative namespace state and
		// atomically promote the same started intent, never re-run a mutation.
		result, reconstructErr := juicefsStartedReceiptReconstructor(r)
		if reconstructErr == nil {
			completed := r
			completed.State, completed.Result = "succeeded", result
			if err := juicefsWriteOperationReceipt(completed); err != nil {
				return nil, errors.New("JuiceFS operation completion receipt remains unavailable")
			}
			r = completed
		} else if time.Since(r.UpdatedAt) < juicefsManualResolutionGrace {
			// The original command may still be running while its response is
			// being status-polled. Preserve started (and its timestamp) until
			// the bounded grace expires; an exact completion receipt below may
			// then supersede it without accepting any mismatched replay.
		} else if err := juicefsMarkOperationManualRequired(r); err != nil {
			if !errors.Is(err, errJuiceFSOperationAlreadyResolved) {
				return nil, errors.New("JuiceFS operation recovery state is unavailable")
			}
			if err := readJuiceFSJSON(juicefsOperationReceiptPath(operationID), &r); err != nil || r.State != "succeeded" || r.Result == nil {
				return nil, errors.New("JuiceFS operation completion receipt remains unavailable")
			}
		} else {
			// No raw reconstruction error is returned or persisted. A repeated
			// status command observes this durable operator-resolution state;
			// it cannot spin forever or accidentally re-run a destructive op.
			r.State, r.Resolution = "manual_required", juicefsManualResolution(r.CommandOp)
		}
	}
	status := map[string]any{"operationId": r.OperationID, "kind": r.Kind, "state": r.State, "commandOp": r.CommandOp, "volumeId": r.VolumeID, "organizationId": r.OrganizationID}
	if (r.State == "succeeded" || (r.State == "cancelled" && juicefsCancelledCreateReceiptValid(r))) && r.Result != nil {
		status["result"] = r.Result
	}
	if r.AttachmentID != "" {
		status["attachmentId"] = r.AttachmentID
	}
	if r.SnapshotID != "" {
		status["snapshotId"] = r.SnapshotID
	}
	if r.TargetVolumeID != "" {
		status["targetVolumeId"] = r.TargetVolumeID
	}
	if r.WorkspaceID != "" {
		status["workspaceId"] = r.WorkspaceID
	}
	if r.ProjectID != "" {
		status["projectId"] = r.ProjectID
	}
	if r.CheckpointID != "" {
		status["checkpointId"] = r.CheckpointID
	}
	if r.MergeID != "" {
		status["mergeId"] = r.MergeID
	}
	if r.VolumeGeneration != "" {
		status["volumeGeneration"] = r.VolumeGeneration
	}
	if r.NamespaceFingerprint != "" {
		status["namespaceFingerprint"] = r.NamespaceFingerprint
	}
	if r.CommandOp == "volume.juicefs_root_recovery_ack" {
		status["incidentId"] = r.QuotaRepairIncidentID
		status["previousRootGeneration"] = r.PreviousRootGeneration
		status["rootGeneration"] = r.RootGeneration
	}
	if r.CommandOp == "volume.juicefs_root_recovery_conservative_init" {
		// The parent quota-repair reconciler must fence a status-mediated retry
		// to the same incident and lease as the original receipt.
		status["quotaRepairIncidentId"] = r.QuotaRepairIncidentID
		status["quotaRepairLeaseId"] = r.QuotaRepairLeaseID
	}
	if r.State == "manual_required" || r.State == "superseded" {
		status["resolution"] = r.Resolution
	}
	return status, nil
}

// juicefsReconstructStartedOperation is deliberately read-only. It covers the
// operations whose post-effect side is independently provable: exact detached
// transport absence, skip-trash volume absence, restore ready evidence, and
// canonical Git operation refs/trailers. Anything not proven remains started
// and fenced rather than being guessed successful.
func juicefsReconstructStartedOperation(r juicefsOperationReceipt) (map[string]any, error) {
	if err := juicefsQuotaLeaseNotRetired(r.VolumeID, r.QuotaRepairLeaseID); err != nil {
		return nil, err
	}
	switch r.CommandOp {
	case "volume.juicefs_bootstrap":
		c, err := juicefsConfigFromEnv()
		if err != nil || os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" || os.Getenv("PT_JUICEFS_BOOTSTRAP_OWNER") != "0" {
			return nil, errors.New("bootstrap reconstruction carrier is unavailable")
		}
		fp, err := juicefsBootstrapFingerprint(c)
		if err != nil || fp != r.BootstrapFingerprint {
			return nil, errors.New("bootstrap reconstruction fingerprint differs")
		}
		var state juicefsBootstrapCommandState
		if err := readJuiceFSJSON(juicefsBootstrapCommandPath(), &state); err != nil || state.State != "ready" || state.OperationID != r.OperationID || state.LeaseID != r.LeaseID || state.Fingerprint != r.BootstrapFingerprint || state.UUID == "" || state.UUID != c.FilesystemUUID || !juicefsRuntimeHealthy(c) {
			return nil, errors.New("bootstrap reconstruction evidence is not ready")
		}
		configFP, err := juicefsConfigFingerprint(c)
		if err != nil {
			return nil, err
		}
		return map[string]any{"filesystemUuid": c.FilesystemUUID, "bootstrapConfigFingerprint": fp, "configFingerprint": configFP}, nil

	case "volume.juicefs_join":
		c, err := juicefsConfigFromEnv()
		if err != nil || os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" || os.Getenv("PT_JUICEFS_BOOTSTRAP_OWNER") != "0" {
			return nil, errors.New("join reconstruction carrier is unavailable")
		}
		fp, err := juicefsBootstrapFingerprint(c)
		if err != nil || fp != r.BootstrapFingerprint || c.FilesystemUUID != r.FilesystemUUID || !juicefsRuntimeHealthy(c) {
			return nil, errors.New("join reconstruction identity differs")
		}
		var state juicefsBootstrapCommandState
		if err := readJuiceFSJSON("/var/lib/platinum/juicefs/join-command.json", &state); err != nil || state.State != "ready" || state.OperationID != r.OperationID || state.Fingerprint != r.BootstrapFingerprint || state.ConfigFingerprint != r.ConfigFingerprint || state.UUID != r.FilesystemUUID {
			return nil, errors.New("join reconstruction evidence is not ready")
		}
		configFP, err := juicefsConfigFingerprint(c)
		if err != nil || configFP != r.ConfigFingerprint {
			return nil, errors.New("join reconstruction configuration differs")
		}
		return map[string]any{"filesystemUuid": c.FilesystemUUID, "bootstrapConfigFingerprint": fp, "configFingerprint": configFP}, nil

	case "volume.juicefs_usage":
		return juicefsUsage(juicefsVolumeRequest{VolumeID: r.VolumeID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, OperationID: r.OperationID, QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota, VolumeGeneration: r.VolumeGeneration})

	case "volume.juicefs_create", "volume.juicefs_resize":
		c, err := juicefsConfigFromEnv()
		if err != nil || juicefsReady(c, r.NamespaceFingerprint) != nil {
			return nil, errors.New("volume quota reconstruction cannot verify namespace")
		}
		export, err := openJuiceFSConfinedExport(c, juicefsAttachmentMeta{OrganizationID: r.OrganizationID, VolumeID: r.VolumeID})
		if err != nil {
			return nil, errors.New("volume quota reconstruction cannot open live directory")
		}
		export.Close()
		if _, err := verifyJuiceFSQuota(c, r.OrganizationID, r.VolumeID, r.ProjectQuotaBytes, r.ProjectInodeQuota); err != nil {
			return nil, err
		}
		return map[string]any{"volumeId": r.VolumeID, "organizationId": r.OrganizationID, "quotaBytes": r.ProjectQuotaBytes, "inodeQuota": r.ProjectInodeQuota, "volumeGeneration": r.VolumeGeneration, "namespaceFingerprint": r.NamespaceFingerprint}, nil

	case "volume.juicefs_quota_repair":
		// Do not infer a repair completion from an ordinary quota read. The
		// durable ready marker is written only after `quota check --repair
		// --strict`, exact quota readback and strict logical summary succeeded
		// under the exact CP incident/lease identity.
		state, err := juicefsReadQuotaRecoveryState(r.VolumeID)
		if err != nil || (state.State != "ready" && state.State != "acknowledged") || state.OrganizationID != r.OrganizationID || state.NamespaceFingerprint != r.NamespaceFingerprint || state.VolumeGeneration != r.VolumeGeneration || state.QuotaBytes != r.ProjectQuotaBytes || state.InodeQuota != r.ProjectInodeQuota || state.OperationID != r.OperationID || state.QuotaRepairLeaseID != r.QuotaRepairLeaseID || state.QuotaRepairIncidentID != r.QuotaRepairIncidentID || state.LogicalBytes < 0 || state.LogicalInodes < 0 {
			return nil, errors.New("quota repair reconstruction evidence is not ready")
		}
		p := juicefsQuotaRepairRequest{juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: r.VolumeID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, OperationID: r.OperationID, QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota, VolumeGeneration: r.VolumeGeneration}, QuotaRepairLeaseID: r.QuotaRepairLeaseID, QuotaRepairIncidentID: r.QuotaRepairIncidentID}
		return juicefsQuotaRepairResult(p, state, false), nil

	case "volume.juicefs_quota_repair_ack":
		state, err := juicefsReadQuotaRecoveryState(r.VolumeID)
		if err != nil || state.State != "acknowledged" || state.OrganizationID != r.OrganizationID || state.NamespaceFingerprint != r.NamespaceFingerprint || state.VolumeGeneration != r.VolumeGeneration || state.QuotaBytes != r.ProjectQuotaBytes || state.InodeQuota != r.ProjectInodeQuota || state.OperationID != r.RepairOperationID || state.AckOperationID != r.OperationID || state.QuotaRepairLeaseID != r.QuotaRepairLeaseID || state.QuotaRepairIncidentID != r.QuotaRepairIncidentID || state.LogicalBytes < 0 || state.LogicalInodes < 0 {
			return nil, errors.New("quota repair acknowledgement reconstruction evidence is not ready")
		}
		p := juicefsQuotaRepairRequest{juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: r.VolumeID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, OperationID: r.OperationID, QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota, VolumeGeneration: r.VolumeGeneration}, QuotaRepairLeaseID: r.QuotaRepairLeaseID, QuotaRepairIncidentID: r.QuotaRepairIncidentID, RepairOperationID: r.RepairOperationID}
		return juicefsQuotaRepairResult(p, state, true), nil

	case "volume.juicefs_root_recovery_ack":
		var state juicefsRootRecoveryState
		if err := readJuiceFSJSON(juicefsRootRecoveryStatePath(r.AttachmentID), &state); err != nil || state.State != "acknowledged" || state.AckOperationID != r.OperationID || state.IncidentID != r.QuotaRepairIncidentID || state.AttachmentID != r.AttachmentID || state.VolumeID != r.VolumeID || state.OrganizationID != r.OrganizationID || state.NamespaceFingerprint != r.NamespaceFingerprint || state.VolumeGeneration != r.VolumeGeneration || state.AttachEpoch != r.OldAttachEpoch || state.NewAttachEpoch != r.NewAttachEpoch || juicefsPublicRootGeneration(state.PreviousRootGeneration) != r.PreviousRootGeneration || juicefsPublicRootGeneration(state.RootGeneration) != r.RootGeneration {
			return nil, errors.New("root recovery acknowledgement reconstruction evidence is not ready")
		}
		return map[string]any{"attachmentId": r.AttachmentID, "volumeId": r.VolumeID, "volumeGeneration": r.VolumeGeneration, "incidentId": r.QuotaRepairIncidentID, "previousRootGeneration": r.PreviousRootGeneration, "rootGeneration": r.RootGeneration, "oldAttachEpoch": r.OldAttachEpoch, "newAttachEpoch": r.NewAttachEpoch, "acknowledged": true}, nil

	case "volume.juicefs_root_recovery_incident_ack":
		var state juicefsRootRecoveryIncidentState
		if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(r.QuotaRepairIncidentID), &state); err != nil || state.State != "acknowledged" || state.AckOperationID != r.OperationID || state.IncidentID != r.QuotaRepairIncidentID || juicefsPublicRootGeneration(state.PreviousRootGeneration) != r.PreviousRootGeneration || juicefsPublicRootGeneration(state.RootGeneration) != r.RootGeneration || state.AgentGeneration != r.AgentGeneration || state.QuotaRecoveryManifestComplete != r.QuotaRecoveryManifestComplete || state.RootTransportRecoveryManifestComplete != r.RootTransportRecoveryManifestComplete || state.GitQuotaRecoveryManifestComplete != r.GitQuotaRecoveryManifestComplete || state.QuotaRecoveryCount != r.QuotaRecoveryCount || state.RootTransportRecoveryCount != r.RootTransportRecoveryCount || state.GitQuotaRecoveryCount != r.GitQuotaRecoveryCount || state.QuotaRecoveryDigest != r.QuotaRecoveryDigest || state.RootTransportRecoveryDigest != r.RootTransportRecoveryDigest || state.GitQuotaRecoveryDigest != r.GitQuotaRecoveryDigest {
			return nil, errors.New("root recovery incident acknowledgement reconstruction evidence is not ready")
		}
		return map[string]any{"incidentId": r.QuotaRepairIncidentID, "previousRootGeneration": r.PreviousRootGeneration, "rootGeneration": r.RootGeneration, "agentGeneration": r.AgentGeneration, "quotaRecoveryManifestComplete": r.QuotaRecoveryManifestComplete, "rootTransportRecoveryManifestComplete": r.RootTransportRecoveryManifestComplete, "gitQuotaRecoveryManifestComplete": r.GitQuotaRecoveryManifestComplete, "quotaRecoveryCount": r.QuotaRecoveryCount, "rootTransportRecoveryCount": r.RootTransportRecoveryCount, "gitQuotaRecoveryCount": r.GitQuotaRecoveryCount, "quotaRecoveryDigest": r.QuotaRecoveryDigest, "rootTransportRecoveryDigest": r.RootTransportRecoveryDigest, "gitQuotaRecoveryDigest": r.GitQuotaRecoveryDigest, "acknowledged": true}, nil

	case "volume.juicefs_root_recovery_conservative_init":
		// This stage is reconstructed only from the durable required state that
		// it created; a current quota/readback alone is not completion evidence.
		if r.VolumeID != "" {
			state, err := juicefsReadQuotaRecoveryState(r.VolumeID)
			if err != nil || state.VolumeID != r.VolumeID || state.OrganizationID != r.OrganizationID || state.NamespaceFingerprint != r.NamespaceFingerprint || state.VolumeGeneration != r.VolumeGeneration || state.QuotaBytes != r.ProjectQuotaBytes || state.InodeQuota != r.ProjectInodeQuota || state.QuotaRepairIncidentID != r.QuotaRepairIncidentID || state.QuotaRepairLeaseID != r.QuotaRepairLeaseID || state.AgentGeneration != r.AgentGeneration || juicefsPublicRootGeneration(state.PreviousRootGeneration) != r.PreviousRootGeneration || juicefsPublicRootGeneration(state.RootGeneration) != r.RootGeneration || (state.State != "required" && state.State != "repairing" && state.State != "ready" && state.State != "acknowledged") {
				return nil, errors.New("conservative volume recovery reconstruction evidence is unavailable")
			}
			return map[string]any{"resourceId": r.VolumeID, "incidentId": r.QuotaRepairIncidentID, "quotaRepairLeaseId": r.QuotaRepairLeaseID, "initialized": true}, nil
		}
		state, err := juicefsReadGitQuotaRecoveryState(r.ProjectID)
		if err != nil || state.ProjectID != r.ProjectID || state.OrganizationID != r.OrganizationID || state.NamespaceFingerprint != r.NamespaceFingerprint || state.ProjectQuotaBytes != r.ProjectQuotaBytes || state.ProjectInodeQuota != r.ProjectInodeQuota || state.QuotaRepairIncidentID != r.QuotaRepairIncidentID || state.QuotaRepairLeaseID != r.QuotaRepairLeaseID || state.AgentGeneration != r.AgentGeneration || juicefsPublicRootGeneration(state.PreviousRootGeneration) != r.PreviousRootGeneration || juicefsPublicRootGeneration(state.RootGeneration) != r.RootGeneration || (state.State != "required" && state.State != "repairing" && state.State != "ready" && state.State != "acknowledged") {
			return nil, errors.New("conservative Git recovery reconstruction evidence is unavailable")
		}
		return map[string]any{"resourceId": r.ProjectID, "incidentId": r.QuotaRepairIncidentID, "quotaRepairLeaseId": r.QuotaRepairLeaseID, "initialized": true}, nil

	case "volume.juicefs_root_recovery_attach", "volume.juicefs_recovery_attach":
		p := juicefsRootRecoveryAttachRequest{juicefsAttachmentMeta: juicefsAttachmentMeta{
			AttachmentID: r.AttachmentID, VolumeID: r.VolumeID, OrganizationID: r.OrganizationID,
			SandboxID: r.SandboxID, MountPath: r.MountPath, Subpath: r.Subpath, Mode: r.Mode,
			NamespaceFingerprint: r.NamespaceFingerprint, QuotaBytes: r.ProjectQuotaBytes,
			InodeQuota: r.ProjectInodeQuota, VolumeGeneration: r.VolumeGeneration,
			AttachEpoch: r.AttachEpoch, OperationID: r.OperationID,
		}, IncidentID: r.QuotaRepairIncidentID, QuotaRepairLeaseID: r.QuotaRepairLeaseID,
			PreviousRootGeneration: r.PreviousRootGeneration, RootGeneration: r.RootGeneration,
			AgentGeneration: r.AgentGeneration}
		if err := p.validated(); err != nil || !juicefsRecoveryAttachmentTransportActive(p.juicefsAttachmentMeta) {
			return nil, errors.New("recovery-owned attachment reconstruction evidence is not active")
		}
		if r.CommandOp == "volume.juicefs_root_recovery_attach" && juicefsRootRecoveryAttachIncidentActive(p) != nil {
			return nil, errors.New("recovery-owned attachment reconstruction does not match the active root incident")
		}
		if r.CommandOp == "volume.juicefs_recovery_attach" {
			c, err := juicefsConfigFromEnv()
			if p.Mode != "rw" || err != nil || juicefsReady(c, p.NamespaceFingerprint) != nil {
				return nil, errors.New("peer recovery attachment reconstruction host is not ready")
			}
		}
		return juicefsRootRecoveryAttachResult(p), nil

	case "volume.juicefs_attach":
		state, err := readJuiceFSAttachmentState(r.AttachmentID)
		if err != nil || state.RecoveryState != "active" || state.Meta.AttachmentID != r.AttachmentID || state.Meta.VolumeID != r.VolumeID || state.Meta.OrganizationID != r.OrganizationID || state.Meta.SandboxID != r.SandboxID || state.Meta.MountPath != r.MountPath || state.Meta.Subpath != r.Subpath || state.Meta.Mode != r.Mode || state.Meta.AttachEpoch != r.AttachEpoch || state.Meta.VolumeGeneration != r.VolumeGeneration || state.Meta.NamespaceFingerprint != r.NamespaceFingerprint {
			return nil, errors.New("attachment reconstruction evidence is not active")
		}
		if err := juicefsProvePersistedAttachmentTransport(state, r.Mode == "ro", "active"); err != nil {
			return nil, errors.New("attachment reconstruction transport is not positively proven")
		}
		return map[string]any{"attachmentId": r.AttachmentID, "volumeId": r.VolumeID, "organizationId": r.OrganizationID, "volumeGeneration": r.VolumeGeneration, "attachEpoch": r.AttachEpoch, "guestVerified": true}, nil

	case "volume.juicefs_detach", "volume.juicefs_quiesce":
		p := juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: r.VolumeID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, OperationID: r.OperationID, QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota, VolumeGeneration: r.VolumeGeneration}, AttachmentID: r.AttachmentID, SandboxID: r.SandboxID, MountPath: r.MountPath, AttachEpoch: r.AttachEpoch}
		// Mount path is root-only receipt data and never appears in the status
		// envelope. It is required to prove the old guest mount is absent.
		if p.MountPath == "" {
			return nil, errors.New("detach reconstruction lacks a safe mount identity")
		}
		if err := juicefsResumeInterruptedDetach(p); err != nil {
			return nil, err
		}
		if err := juicefsProveAttachmentAbsent(p); err != nil {
			return nil, err
		}
		result := map[string]any{"attachmentId": r.AttachmentID, "volumeId": r.VolumeID, "volumeGeneration": r.VolumeGeneration, "attachEpoch": r.AttachEpoch, "detached": true}
		if r.CommandOp == "volume.juicefs_quiesce" {
			result["quiesced"] = true
		}
		return result, nil

	case "volume.juicefs_checkpoint_quiesce", "volume.juicefs_checkpoint_resume":
		p := juicefsCheckpointQuiesceRequest{juicefsDetachRequest: juicefsDetachRequest{
			juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: r.VolumeID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, OperationID: r.OperationID, QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota, VolumeGeneration: r.VolumeGeneration, CheckpointLeaseID: r.CheckpointLeaseID},
			AttachmentID:         r.AttachmentID, SandboxID: r.SandboxID, MountPath: r.MountPath, AttachEpoch: r.AttachEpoch,
		}, Subpath: r.Subpath, Mode: r.Mode, QuiesceOperationID: r.QuiesceOperationID, RetainedCheckpointCancellation: r.RetainedCheckpointCancellation}
		p.CheckpointProtocolVersion = r.CheckpointProtocolVersion
		if r.CommandOp == "volume.juicefs_checkpoint_resume" {
			// An intent can precede both the quiesce and cancellation tombstone.
			// The exact original operation still fences delayed quiesce delivery.
			return checkpointResumeJuiceFSAttachment(p)
		}
		state, err := readJuiceFSCheckpointQuiesceState(r.AttachmentID)
		if err != nil || !juicefsCheckpointQuiesceIdentityMatches(state, p) {
			return nil, errors.New("checkpoint barrier reconstruction lacks exact durable identity")
		}
		if r.CommandOp == "volume.juicefs_checkpoint_quiesce" {
			if p.CheckpointProtocolVersion == 2 {
				juicefsRuntimeCheckpointMu.Lock()
				defer juicefsRuntimeCheckpointMu.Unlock()
				unlock := juicefsAttachmentLock(p.AttachmentID)
				defer unlock()
				return juicefsReproveRuntimeQuiesce(p, state, juicefsRuntimeCheckpointIO)
			}
			if state.OperationID != r.OperationID || state.State != "quiesced" {
				return nil, errors.New("checkpoint quiesce reconstruction evidence is not ready")
			}
			if state.Protocol != "" {
				return nil, errors.New("checkpoint quiesce reconstruction has unknown protocol")
			}
			attachment, proofErr := readJuiceFSAttachmentState(r.AttachmentID)
			if proofErr != nil || !juicefsCheckpointBarrierMatchesAttachmentState(state, attachment) || juicefsProvePersistedAttachmentTransport(attachment, true, "active", "checkpoint_quiesced") != nil {
				return nil, errors.New("checkpoint quiesce barrier cannot be reproven")
			}
			return juicefsCheckpointQuiesceResult(p, false), nil
		}
		return nil, errors.New("checkpoint reconstruction command is unsupported")

	case "volume.juicefs_delete":
		return juicefsReconstructVolumeDelete(r)

	case "volume.juicefs_snapshot":
		if r.CheckpointProtocolVersion == 2 {
			return juicefsRuntimeCheckpointPublishedEvidence(juicefsSnapshotRequest{juicefsVolumeRequest: juicefsVolumeRequest{
				CheckpointProtocolVersion: r.CheckpointProtocolVersion, VolumeID: r.VolumeID, OrganizationID: r.OrganizationID,
				NamespaceFingerprint: r.NamespaceFingerprint, OperationID: r.OperationID, QuotaBytes: r.ProjectQuotaBytes,
				InodeQuota: r.ProjectInodeQuota, VolumeGeneration: r.VolumeGeneration, CheckpointLeaseID: r.CheckpointLeaseID,
			}, SnapshotID: r.SnapshotID, SourceGeneration: r.SourceGeneration})
		}
		c, err := juicefsConfigFromEnv()
		if err != nil || juicefsReady(c, r.NamespaceFingerprint) != nil {
			return nil, errors.New("checkpoint reconstruction cannot verify namespace")
		}
		state, err := readJuiceFSSnapshotState(c, r.OrganizationID, r.VolumeID, r.SnapshotID)
		if err != nil || state.State != "ready" || state.OperationID != r.OperationID || state.CheckpointLeaseID != r.CheckpointLeaseID || state.SourceGeneration < 0 {
			return nil, errors.New("checkpoint reconstruction evidence is not ready")
		}
		return map[string]any{"volumeId": r.VolumeID, "snapshotId": r.SnapshotID, "sourceGeneration": state.SourceGeneration, "volumeGeneration": r.VolumeGeneration, "logicalBytes": state.LogicalBytes, "inodes": state.Inodes, "published": true}, nil

	case "volume.juicefs_snapshot_delete":
		return juicefsReconstructSnapshotDelete(r)

	case "volume.juicefs_restore":
		c, err := juicefsConfigFromEnv()
		if err != nil || juicefsReady(c, r.NamespaceFingerprint) != nil {
			return nil, errors.New("restore reconstruction cannot verify namespace")
		}
		state, err := readJuiceFSRestoreState(c, r.OrganizationID, r.TargetVolumeID, r.SnapshotID)
		if err != nil || state.State != "ready" || state.OperationID != r.OperationID || state.CheckpointLeaseID != r.CheckpointLeaseID || state.SourceVolumeID != r.VolumeID || state.TargetVolumeID != r.TargetVolumeID || state.NamespaceFingerprint != r.NamespaceFingerprint {
			return nil, errors.New("restore reconstruction evidence is not ready")
		}
		if _, err := verifyJuiceFSQuota(c, r.OrganizationID, r.TargetVolumeID, r.TargetQuotaBytes, r.TargetInodeQuota); err != nil {
			return nil, err
		}
		// The restore operation lease is independent from the source snapshot's
		// historical checkpoint lease. The restore evidence above carries and
		// proves the former; comparing it to snapshot evidence would wedge an
		// otherwise-correct lost receipt after a CP stage handoff.
		return map[string]any{"sourceVolumeId": r.VolumeID, "targetVolumeId": r.TargetVolumeID, "snapshotId": r.SnapshotID, "volumeGeneration": r.VolumeGeneration, "targetGeneration": state.TargetGeneration, "verified": true}, nil

	case "volume.juicefs_git_checkpoint", "volume.juicefs_git_merge":
		c, err := juicefsConfigFromEnv()
		if err != nil || juicefsReady(c, r.NamespaceFingerprint) != nil || !juicefsGitRuntimeHealthy(c) {
			return nil, errors.New("Git reconstruction cannot verify capability")
		}
		// Every git process here runs against the shared JuiceFS FUSE mount, and
		// WaitDelay never fires without a deadline. An unbounded reconstruction
		// therefore parks the whole volume.juicefs_status command behind a
		// wedged mount for ever, which is precisely what the status command
		// exists to escape.
		bareCtx, cancelBare := juicefsGitBoundedContext(juicefsGitReadBound)
		defer cancelBare()
		bare, err := juicefsGitOpenBare(bareCtx, c, r.ProjectID, r.OrganizationID)
		if err != nil {
			return nil, err
		}
		kind, stableID := "checkpoints", r.CheckpointID
		if r.CommandOp == "volume.juicefs_git_merge" {
			kind, stableID = "merges", r.MergeID
		}
		expectedRef := "refs/heads/" + r.Branch
		if r.CommandOp == "volume.juicefs_git_merge" {
			expectedRef = "refs/heads/" + r.TargetBranch
		}
		findCtx, cancelFind := juicefsGitBoundedContext(juicefsGitReadBound)
		defer cancelFind()
		commit, tree, found, err := juicefsGitFindOperationCommit(findCtx, bare, kind, stableID, r.OperationID, expectedRef)
		if err != nil || !found {
			return nil, errors.New("Git reconstruction operation marker is unavailable")
		}
		if r.CommandOp == "volume.juicefs_git_checkpoint" {
			return map[string]any{"workspaceId": r.WorkspaceID, "projectId": r.ProjectID, "checkpointId": r.CheckpointID, "branch": r.Branch, "commit": commit, "tree": tree}, nil
		}
		return map[string]any{"projectId": r.ProjectID, "mergeId": r.MergeID, "sourceBranch": r.SourceBranch, "targetBranch": r.TargetBranch, "commit": commit, "tree": tree, "merged": true}, nil

	case "volume.juicefs_git_workspace_create":
		state, _, err := juicefsGitWorkspaceReadProof(juicefsGitRequestFromReceipt(r), "")
		if err != nil {
			return nil, err
		}
		return juicefsGitWorkspaceResult(state), nil

	case "volume.juicefs_git_restore":
		if r.Commit == "" {
			return nil, errors.New("Git restore reconstruction lacks requested commit")
		}
		state, tree, err := juicefsGitWorkspaceReadProof(juicefsGitRequestFromReceipt(r), r.Commit)
		if err != nil {
			return nil, err
		}
		return map[string]any{"workspaceId": state.WorkspaceID, "projectId": state.ProjectID, "checkpointId": r.CheckpointID, "branch": state.Branch, "commit": r.Commit, "tree": tree, "restored": true}, nil

	case "volume.juicefs_git_project_usage":
		return juicefsGitProjectUsage(juicefsGitRequestFromReceipt(r))

	case "volume.juicefs_git_project_quota_repair":
		state, err := juicefsReadGitQuotaRecoveryState(r.ProjectID)
		if err != nil || (state.State != "ready" && state.State != "acknowledged") || state.ProjectID != r.ProjectID || state.OrganizationID != r.OrganizationID || state.NamespaceFingerprint != r.NamespaceFingerprint || state.ProjectQuotaBytes != r.ProjectQuotaBytes || state.ProjectInodeQuota != r.ProjectInodeQuota || state.OperationID != r.OperationID || state.QuotaRepairLeaseID != r.QuotaRepairLeaseID || state.QuotaRepairIncidentID != r.QuotaRepairIncidentID || state.LogicalBytes < 0 || state.LogicalInodes < 0 {
			return nil, errors.New("Git project quota repair reconstruction evidence is not ready")
		}
		p := juicefsGitProjectQuotaRepairRequest{OperationID: r.OperationID, ProjectID: r.ProjectID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, ProjectQuotaBytes: r.ProjectQuotaBytes, ProjectInodeQuota: r.ProjectInodeQuota, QuotaRepairLeaseID: r.QuotaRepairLeaseID, QuotaRepairIncidentID: r.QuotaRepairIncidentID}
		return juicefsGitProjectQuotaRepairResult(p, state, false), nil

	case "volume.juicefs_git_project_quota_repair_ack":
		state, err := juicefsReadGitQuotaRecoveryState(r.ProjectID)
		if err != nil || state.State != "acknowledged" || state.ProjectID != r.ProjectID || state.OrganizationID != r.OrganizationID || state.NamespaceFingerprint != r.NamespaceFingerprint || state.ProjectQuotaBytes != r.ProjectQuotaBytes || state.ProjectInodeQuota != r.ProjectInodeQuota || state.OperationID != r.RepairOperationID || state.AckOperationID != r.OperationID || state.QuotaRepairLeaseID != r.QuotaRepairLeaseID || state.QuotaRepairIncidentID != r.QuotaRepairIncidentID || state.LogicalBytes < 0 || state.LogicalInodes < 0 {
			return nil, errors.New("Git project quota repair acknowledgement reconstruction evidence is not ready")
		}
		p := juicefsGitProjectQuotaRepairRequest{OperationID: r.OperationID, RepairOperationID: r.RepairOperationID, ProjectID: r.ProjectID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, ProjectQuotaBytes: r.ProjectQuotaBytes, ProjectInodeQuota: r.ProjectInodeQuota, QuotaRepairLeaseID: r.QuotaRepairLeaseID, QuotaRepairIncidentID: r.QuotaRepairIncidentID}
		return juicefsGitProjectQuotaRepairResult(p, state, true), nil

	case "volume.juicefs_git_project_delete":
		p := juicefsGitRequestFromReceipt(r)
		if err := juicefsGitValidateProjectDeleteRequest(p); err != nil {
			return nil, err
		}
		c, err := juicefsConfigFromEnv()
		if err != nil || !juicefsRuntimeHealthy(c) || juicefsReady(c, p.NamespaceFingerprint) != nil {
			return nil, errors.New("Git project delete reconstruction capability is unavailable")
		}
		gone, err := juicefsConfinedRelativeAbsent(c, []string{"system", "git", p.ProjectID + ".git"})
		if err != nil || !gone {
			return nil, errors.New("Git project delete reconstruction cannot prove absence")
		}
		internalPath, err := juicefsGitProjectInternalPath(p.ProjectID)
		if err != nil {
			return nil, err
		}
		if err := juicefsQuotaPathRemoved(c, internalPath); err != nil {
			return nil, err
		}
		return map[string]any{"projectId": p.ProjectID, "deleted": true, "quotaReleased": true}, nil

	case "volume.juicefs_git_workspace_delete":
		p := juicefsGitRequestFromReceipt(r)
		if p.Purge {
			c, err := juicefsConfigFromEnv()
			if err != nil || juicefsReady(c, p.NamespaceFingerprint) != nil || !juicefsGitRuntimeHealthy(c) {
				return nil, errors.New("Git workspace purge reconstruction capability is unavailable")
			}
			worktreeGone, err := juicefsConfinedRelativeAbsent(c, []string{"orgs", p.OrganizationID, "volumes", p.VolumeID, "live", "workspaces", p.WorkspaceID})
			if err != nil || !worktreeGone {
				return nil, errors.New("Git workspace purge reconstruction worktree remains")
			}
			gitGone, err := juicefsConfinedRelativeAbsent(c, []string{"system", "git", p.ProjectID + ".git", "workspaces", p.WorkspaceID + ".git"})
			if err != nil || !gitGone {
				return nil, errors.New("Git workspace purge reconstruction metadata remains")
			}
			if _, err := juicefsGitProjectEvidence(c, p); err != nil {
				return nil, err
			}
			return map[string]any{"workspaceId": p.WorkspaceID, "projectId": p.ProjectID, "deleted": true}, nil
		}
		// Retention is local desired-state evidence only. Reapplying the exact
		// same receipt intent is safe and gives status a convergence path after
		// a local fsync loss; it never touches the guest tree or canonical repo.
		state := juicefsGitWorkspace{WorkspaceID: p.WorkspaceID, ProjectID: p.ProjectID, OrganizationID: p.OrganizationID, VolumeID: p.VolumeID, SandboxID: p.SandboxID, Branch: p.Branch, BaseCommit: p.BaseCommit, HeadCommit: p.ExpectedHead, State: "retained", OperationID: p.OperationID, RetainUntil: time.Time{}}
		if r.RetainUntil != "" {
			if until, err := time.Parse(time.RFC3339Nano, r.RetainUntil); err == nil {
				state.RetainUntil = until
			} else {
				return nil, errors.New("Git retention reconstruction timestamp is invalid")
			}
		}
		if err := writeJuiceFSJSON(juicefsGitWorkspaceStatePath(p.WorkspaceID), state); err != nil {
			return nil, err
		}
		return map[string]any{"workspaceId": p.WorkspaceID, "projectId": p.ProjectID, "retained": true}, nil
	default:
		return nil, errors.New("JuiceFS operation has no reconstructable completion evidence")
	}
}

// juicefsRecoverReceiptReplay is the only command-redelivery gate for durable
// JuiceFS operations.  A started receipt is an immutable admission record, not
// permission to execute the request again: after a restart we reconstruct its
// physical post-state and atomically promote that same receipt, or return a
// retryable uncertainty so CP keeps every lifecycle fence in place.
func juicefsRecoverReceiptReplay(commandOp string, payload json.RawMessage) (map[string]any, bool, error) {
	if err := juicefsQuotaCommandRetirementGuard(commandOp, payload); err != nil {
		return nil, true, err
	}
	var raw struct {
		CheckpointProtocolVersion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              int `json:"checkpointProtocolVersion"`
		OperationID, FilesystemUUID, LeaseID, BootstrapFingerprint, ConfigFingerprint, WorkspaceID, ProjectID, CheckpointID, MergeID, VolumeID, OrganizationID, AttachmentID, SnapshotID, TargetVolumeID, SandboxID, MountPath, Subpath, Mode, Branch, BaseCommit, ExpectedHead, ActorID, SourceBranch, TargetBranch, ExpectedTarget, Commit, WorkspaceGeneration, RetainUntil, NamespaceFingerprint, CheckpointLeaseID, QuiesceOperationID, QuotaRepairLeaseID, QuotaRepairIncidentID, RepairOperationID, IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration string
		Purge, RetainedCheckpointCancellation, QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete                                                                                                                                                                                                                                                                                                                                                                                                                          bool
		QuotaRecoveryCount, RootTransportRecoveryCount, GitQuotaRecoveryCount                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  int64
		QuotaRecoveryDigest, RootTransportRecoveryDigest, GitQuotaRecoveryDigest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               string
		QuotaBytes, InodeQuota, ProjectQuotaBytes, ProjectInodeQuota, TargetQuotaBytes, TargetInodeQuota, CurrentQuotaBytes, CurrentInodeQuota, AttachEpoch, OldAttachEpoch, NewAttachEpoch, SourceGeneration                                                                                                                                                                                                                                                                                                                                                                  int64
		VolumeGeneration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       json.RawMessage `json:"volumeGeneration"`
	}
	if json.Unmarshal(payload, &raw) != nil || raw.OperationID == "" {
		return nil, false, nil
	}
	if juicefsCommandRequiresAttachEpoch(commandOp) && (raw.AttachEpoch < 1 || raw.AttachEpoch > int64(juicefsMetricsMaxCounter)) {
		return nil, false, nil
	}
	if juicefsCommandRequiresAttachEpoch(commandOp) {
		raw.Commit = raw.MountPath // local receipt only; never included in status/result
	}
	if commandOp == "volume.juicefs_root_recovery_ack" {
		raw.QuotaRepairIncidentID, raw.AttachEpoch = raw.IncidentID, raw.OldAttachEpoch
	}
	if commandOp == "volume.juicefs_root_recovery_attach" || commandOp == "volume.juicefs_recovery_attach" {
		raw.QuotaRepairIncidentID = raw.IncidentID
	}
	if commandOp == "volume.juicefs_root_recovery_incident_ack" || commandOp == "volume.juicefs_root_recovery_conservative_init" {
		raw.QuotaRepairIncidentID = raw.IncidentID
		if commandOp == "volume.juicefs_root_recovery_incident_ack" {
			raw.VolumeGeneration = json.RawMessage(`0`)
		}
	}
	if !strings.HasPrefix(commandOp, "volume.juicefs_git_") && raw.ProjectQuotaBytes == 0 && raw.ProjectInodeQuota == 0 {
		raw.ProjectQuotaBytes, raw.ProjectInodeQuota = raw.QuotaBytes, raw.InodeQuota
	}
	if (commandOp == "volume.juicefs_git_project_quota_repair" || commandOp == "volume.juicefs_git_project_quota_repair_ack") && len(raw.VolumeGeneration) == 0 {
		raw.VolumeGeneration = json.RawMessage(`0`)
	}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return nil, false, nil
	}
	receipt, err := juicefsReadOperationReplayReceipt(raw.OperationID)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, false, nil
		}
		return nil, true, juicefsPostEffectUncertain("durable operation receipt recovery", err)
	}
	if receipt.State == "cancelled" {
		return nil, true, errJuiceFSCreateCancelled
	}
	if receipt.State == "superseded" {
		// This is final for the original executor but intentionally is not a
		// success-shaped reply. Keeping it handled prevents a redelivery from
		// falling through to the old mutating handler after a closure release.
		return nil, true, errors.New("JuiceFS historical operation was superseded by source transport closure")
	}
	startedOrManual := receipt.State == "started" || receipt.State == "manual_required"
	if receipt.CheckpointProtocolVersion != raw.CheckpointProtocolVersion {
		return nil, true, errors.New("JuiceFS checkpoint replay protocol conflicts with original receipt")
	}
	if receipt.RetainedCheckpointCancellation != raw.RetainedCheckpointCancellation {
		return nil, true, errors.New("JuiceFS retained checkpoint cancellation conflicts with original receipt")
	}
	if receipt.CommandOp != commandOp {
		if startedOrManual {
			return nil, true, juicefsPostEffectUncertain("started operation replay identity", errors.New("JuiceFS started receipt command differs from redelivery"))
		}
		return nil, false, nil
	}
	if commandOp == "volume.juicefs_bootstrap" && (receipt.LeaseID != raw.LeaseID || receipt.BootstrapFingerprint != raw.BootstrapFingerprint) {
		if startedOrManual {
			return nil, true, juicefsPostEffectUncertain("started operation replay identity", errors.New("JuiceFS started bootstrap receipt differs from redelivery"))
		}
		return nil, false, nil
	}
	if commandOp == "volume.juicefs_join" && (receipt.FilesystemUUID != raw.FilesystemUUID || receipt.BootstrapFingerprint != raw.BootstrapFingerprint || receipt.ConfigFingerprint != raw.ConfigFingerprint) {
		if startedOrManual {
			return nil, true, juicefsPostEffectUncertain("started operation replay identity", errors.New("JuiceFS started join receipt differs from redelivery"))
		}
		return nil, false, nil
	}
	if receipt.WorkspaceID != raw.WorkspaceID || receipt.ProjectID != raw.ProjectID || receipt.CheckpointID != raw.CheckpointID || receipt.MergeID != raw.MergeID || receipt.VolumeID != raw.VolumeID || receipt.OrganizationID != raw.OrganizationID || receipt.AttachmentID != raw.AttachmentID || receipt.SnapshotID != raw.SnapshotID || receipt.SourceGeneration != raw.SourceGeneration || receipt.TargetVolumeID != raw.TargetVolumeID || receipt.SandboxID != raw.SandboxID || receipt.MountPath != raw.MountPath || receipt.Subpath != raw.Subpath || receipt.Mode != raw.Mode || receipt.Branch != raw.Branch || receipt.BaseCommit != raw.BaseCommit || receipt.ExpectedHead != raw.ExpectedHead || receipt.ActorID != raw.ActorID || receipt.SourceBranch != raw.SourceBranch || receipt.TargetBranch != raw.TargetBranch || receipt.ExpectedTarget != raw.ExpectedTarget || receipt.Commit != raw.Commit || receipt.WorkspaceGeneration != raw.WorkspaceGeneration || receipt.RetainUntil != raw.RetainUntil || receipt.Purge != raw.Purge || receipt.ProjectQuotaBytes != raw.ProjectQuotaBytes || receipt.ProjectInodeQuota != raw.ProjectInodeQuota || receipt.TargetQuotaBytes != raw.TargetQuotaBytes || receipt.TargetInodeQuota != raw.TargetInodeQuota || receipt.CurrentQuotaBytes != raw.CurrentQuotaBytes || receipt.CurrentInodeQuota != raw.CurrentInodeQuota || receipt.AttachEpoch != raw.AttachEpoch || receipt.VolumeGeneration != generation || receipt.NamespaceFingerprint != raw.NamespaceFingerprint || receipt.CheckpointLeaseID != raw.CheckpointLeaseID || receipt.QuiesceOperationID != raw.QuiesceOperationID || receipt.QuotaRepairLeaseID != raw.QuotaRepairLeaseID || receipt.QuotaRepairIncidentID != raw.QuotaRepairIncidentID || receipt.RepairOperationID != raw.RepairOperationID || receipt.PreviousRootGeneration != raw.PreviousRootGeneration || receipt.RootGeneration != raw.RootGeneration || receipt.AgentGeneration != raw.AgentGeneration || receipt.QuotaRecoveryManifestComplete != raw.QuotaRecoveryManifestComplete || receipt.RootTransportRecoveryManifestComplete != raw.RootTransportRecoveryManifestComplete || receipt.GitQuotaRecoveryManifestComplete != raw.GitQuotaRecoveryManifestComplete || receipt.QuotaRecoveryCount != raw.QuotaRecoveryCount || receipt.RootTransportRecoveryCount != raw.RootTransportRecoveryCount || receipt.GitQuotaRecoveryCount != raw.GitQuotaRecoveryCount || receipt.QuotaRecoveryDigest != raw.QuotaRecoveryDigest || receipt.RootTransportRecoveryDigest != raw.RootTransportRecoveryDigest || receipt.GitQuotaRecoveryDigest != raw.GitQuotaRecoveryDigest || receipt.OldAttachEpoch != raw.OldAttachEpoch || receipt.NewAttachEpoch != raw.NewAttachEpoch {
		if startedOrManual {
			return nil, true, juicefsPostEffectUncertain("started operation replay identity", errors.New("JuiceFS started receipt identity differs from redelivery"))
		}
		return nil, false, nil
	}
	switch receipt.State {
	case "succeeded":
		return receipt.Result, true, nil
	case "manual_required":
		if commandOp == "volume.juicefs_join" {
			if result, ok, err := juicefsJoinRecoveryReplay(raw.OperationID, raw.FilesystemUUID, raw.BootstrapFingerprint, raw.ConfigFingerprint, payload); ok {
				if err != nil {
					return nil, true, err
				}
				completed := receipt
				completed.State, completed.Result = "succeeded", result
				if err := juicefsJoinRecoveryWriteReceipt(completed); err != nil {
					return nil, true, juicefsPostEffectUncertain("join recovery completion receipt", err)
				}
				return result, true, nil
			}
		}
		// Status is the only CP-visible path for the bounded manual taxonomy.
		// Returning retryable here prevents a later redelivery from being
		// misclassified as an ordinary terminal failure and clearing its fence.
		return nil, true, juicefsPostEffectUncertain("manual operation recovery", errors.New("JuiceFS operation requires manual recovery"))
	case "started":
		if commandOp == "volume.juicefs_join" {
			if result, ok, err := juicefsJoinRecoveryReplay(raw.OperationID, raw.FilesystemUUID, raw.BootstrapFingerprint, raw.ConfigFingerprint, payload); ok {
				if err != nil {
					return nil, true, err
				}
				completed := receipt
				completed.State, completed.Result = "succeeded", result
				if err := juicefsJoinRecoveryWriteReceipt(completed); err != nil {
					return nil, true, juicefsPostEffectUncertain("join recovery completion receipt", err)
				}
				return result, true, nil
			}
		}
		result, reconstructErr := juicefsStartedReceiptReconstructor(receipt)
		if reconstructErr != nil {
			return nil, true, juicefsPostEffectUncertain("started operation read-only reconstruction", reconstructErr)
		}
		completed := receipt
		completed.State, completed.Result = "succeeded", result
		if err := juicefsWriteOperationReceipt(completed); err != nil {
			return nil, true, juicefsPostEffectUncertain("started operation completion receipt", err)
		}
		return result, true, nil
	default:
		return nil, true, juicefsPostEffectUncertain("durable operation receipt recovery", errors.New("JuiceFS operation receipt has an invalid state"))
	}
}

func juicefsJoinRecoveryReplay(operationID, filesystemUUID, bootstrapFingerprint, configFingerprint string, payload json.RawMessage) (map[string]any, bool, error) {
	var p struct {
		Recovery *juicefsJoinRecoveryContext `json:"recovery"`
	}
	if json.Unmarshal(payload, &p) != nil || p.Recovery == nil {
		return nil, false, nil
	}
	result, err := joinJuiceFS(operationID, filesystemUUID, bootstrapFingerprint, configFingerprint, p.Recovery)
	return result, true, err
}

// juicefsReceiptReplay preserves the two-value helper used by focused receipt
// tests and callers that only accept a durable success. Production command
// handling uses juicefsRecoverReceiptReplay so it can surface a started/manual
// receipt as retryable instead of falling through to a mutation.
func juicefsReceiptReplay(commandOp string, payload json.RawMessage) (map[string]any, bool) {
	result, replayed, err := juicefsRecoverReceiptReplay(commandOp, payload)
	return result, replayed && err == nil
}

func juicefsPersistCompletionReceipt(commandOp string, payload json.RawMessage, result any) error {
	kind := juicefsCommandKind(commandOp)
	if kind == "" {
		return nil
	}
	resultMap, ok := result.(map[string]any)
	if !ok || resultMap == nil {
		return errors.New("JuiceFS completion has no safe result")
	}
	var raw struct {
		CheckpointProtocolVersion                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              int `json:"checkpointProtocolVersion"`
		OperationID, VolumeID, OrganizationID, AttachmentID, SnapshotID, TargetVolumeID, WorkspaceID, ProjectID, CheckpointID, MergeID, SandboxID, MountPath, Subpath, Mode, Branch, BaseCommit, ExpectedHead, ActorID, SourceBranch, TargetBranch, ExpectedTarget, Commit, WorkspaceGeneration, RetainUntil, NamespaceFingerprint, FilesystemUUID, LeaseID, BootstrapFingerprint, ConfigFingerprint, CheckpointLeaseID, QuiesceOperationID, QuotaRepairLeaseID, QuotaRepairIncidentID, RepairOperationID, IncidentID, PreviousRootGeneration, RootGeneration, AgentGeneration string
		Purge, RetainedCheckpointCancellation, QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete                                                                                                                                                                                                                                                                                                                                                                                                                          bool
		QuotaRecoveryCount, RootTransportRecoveryCount, GitQuotaRecoveryCount                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  int64
		QuotaRecoveryDigest, RootTransportRecoveryDigest, GitQuotaRecoveryDigest                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               string
		QuotaBytes, InodeQuota, ProjectQuotaBytes, ProjectInodeQuota, TargetQuotaBytes, TargetInodeQuota, CurrentQuotaBytes, CurrentInodeQuota, AttachEpoch, OldAttachEpoch, NewAttachEpoch, SourceGeneration                                                                                                                                                                                                                                                                                                                                                                  int64
		VolumeGeneration                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       json.RawMessage `json:"volumeGeneration"`
	}
	if err := json.Unmarshal(payload, &raw); err != nil || raw.OperationID == "" {
		return errors.New("JuiceFS completion payload has no durable operation identity")
	}
	if juicefsCommandRequiresAttachEpoch(commandOp) {
		raw.Commit = raw.MountPath // local receipt only; never included in status/result
	}
	if commandOp == "volume.juicefs_root_recovery_ack" {
		raw.QuotaRepairIncidentID, raw.AttachEpoch = raw.IncidentID, raw.OldAttachEpoch
	}
	if commandOp == "volume.juicefs_root_recovery_attach" || commandOp == "volume.juicefs_recovery_attach" {
		raw.QuotaRepairIncidentID = raw.IncidentID
	}
	if commandOp == "volume.juicefs_root_recovery_incident_ack" || commandOp == "volume.juicefs_root_recovery_conservative_init" {
		raw.QuotaRepairIncidentID = raw.IncidentID
		if commandOp == "volume.juicefs_root_recovery_incident_ack" {
			raw.VolumeGeneration = json.RawMessage(`0`)
		}
	}
	if !strings.HasPrefix(commandOp, "volume.juicefs_git_") && raw.ProjectQuotaBytes == 0 && raw.ProjectInodeQuota == 0 {
		raw.ProjectQuotaBytes, raw.ProjectInodeQuota = raw.QuotaBytes, raw.InodeQuota
	}
	if (commandOp == "volume.juicefs_git_project_quota_repair" || commandOp == "volume.juicefs_git_project_quota_repair_ack") && len(raw.VolumeGeneration) == 0 {
		raw.VolumeGeneration = json.RawMessage(`0`)
	}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return err
	}
	if raw.VolumeID == "" {
		if id, _ := resultMap["volumeId"].(string); id != "" {
			raw.VolumeID = id
		}
	}
	if raw.AttachmentID == "" {
		raw.AttachmentID, _ = resultMap["attachmentId"].(string)
	}
	if raw.AttachEpoch == 0 {
		if epoch, ok := juicefsResultAttachEpoch(resultMap); ok {
			raw.AttachEpoch = epoch
		}
	}
	if juicefsCommandRequiresAttachEpoch(commandOp) {
		epoch, ok := juicefsResultAttachEpoch(resultMap)
		if raw.AttachEpoch < 1 || raw.AttachEpoch > int64(juicefsMetricsMaxCounter) || !ok || epoch != raw.AttachEpoch {
			return errors.New("JuiceFS completion receipt is missing its exact attach epoch")
		}
	}
	if raw.SnapshotID == "" {
		raw.SnapshotID, _ = resultMap["snapshotId"].(string)
	}
	if raw.TargetVolumeID == "" {
		raw.TargetVolumeID, _ = resultMap["targetVolumeId"].(string)
	}
	if raw.WorkspaceID == "" {
		raw.WorkspaceID, _ = resultMap["workspaceId"].(string)
	}
	if raw.ProjectID == "" {
		raw.ProjectID, _ = resultMap["projectId"].(string)
	}
	if raw.CheckpointID == "" {
		raw.CheckpointID, _ = resultMap["checkpointId"].(string)
	}
	if raw.MergeID == "" {
		raw.MergeID, _ = resultMap["mergeId"].(string)
	}
	if raw.NamespaceFingerprint == "" {
		raw.NamespaceFingerprint, _ = resultMap["namespaceFingerprint"].(string)
	}
	if raw.VolumeID == "" && kind != "bootstrap" && kind != "join" && kind != "root_recovery_incident_ack" && kind != "root_recovery_conservative_init" && !strings.HasPrefix(kind, "git_") {
		return errors.New("JuiceFS completion receipt is missing volume identity")
	}
	return juicefsWriteOperationReceipt(juicefsOperationReceipt{CheckpointProtocolVersion: raw.CheckpointProtocolVersion, RetainedCheckpointCancellation: raw.RetainedCheckpointCancellation, OperationID: raw.OperationID, Kind: kind, State: "succeeded", CommandOp: commandOp, VolumeID: raw.VolumeID, OrganizationID: raw.OrganizationID, AttachmentID: raw.AttachmentID, SnapshotID: raw.SnapshotID, SourceGeneration: raw.SourceGeneration, TargetVolumeID: raw.TargetVolumeID, WorkspaceID: raw.WorkspaceID, ProjectID: raw.ProjectID, CheckpointID: raw.CheckpointID, MergeID: raw.MergeID, SandboxID: raw.SandboxID, MountPath: raw.MountPath, Subpath: raw.Subpath, Mode: raw.Mode, Branch: raw.Branch, BaseCommit: raw.BaseCommit, ExpectedHead: raw.ExpectedHead, ActorID: raw.ActorID, SourceBranch: raw.SourceBranch, TargetBranch: raw.TargetBranch, ExpectedTarget: raw.ExpectedTarget, Commit: raw.Commit, WorkspaceGeneration: raw.WorkspaceGeneration, RetainUntil: raw.RetainUntil, Purge: raw.Purge, ProjectQuotaBytes: raw.ProjectQuotaBytes, ProjectInodeQuota: raw.ProjectInodeQuota, TargetQuotaBytes: raw.TargetQuotaBytes, TargetInodeQuota: raw.TargetInodeQuota, CurrentQuotaBytes: raw.CurrentQuotaBytes, CurrentInodeQuota: raw.CurrentInodeQuota, AttachEpoch: raw.AttachEpoch, VolumeGeneration: generation, NamespaceFingerprint: raw.NamespaceFingerprint, FilesystemUUID: raw.FilesystemUUID, LeaseID: raw.LeaseID, BootstrapFingerprint: raw.BootstrapFingerprint, ConfigFingerprint: raw.ConfigFingerprint, CheckpointLeaseID: raw.CheckpointLeaseID, QuiesceOperationID: raw.QuiesceOperationID, QuotaRepairLeaseID: raw.QuotaRepairLeaseID, QuotaRepairIncidentID: raw.QuotaRepairIncidentID, RepairOperationID: raw.RepairOperationID, PreviousRootGeneration: raw.PreviousRootGeneration, RootGeneration: raw.RootGeneration, AgentGeneration: raw.AgentGeneration, QuotaRecoveryManifestComplete: raw.QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete: raw.RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete: raw.GitQuotaRecoveryManifestComplete, QuotaRecoveryCount: raw.QuotaRecoveryCount, RootTransportRecoveryCount: raw.RootTransportRecoveryCount, GitQuotaRecoveryCount: raw.GitQuotaRecoveryCount, QuotaRecoveryDigest: raw.QuotaRecoveryDigest, RootTransportRecoveryDigest: raw.RootTransportRecoveryDigest, GitQuotaRecoveryDigest: raw.GitQuotaRecoveryDigest, OldAttachEpoch: raw.OldAttachEpoch, NewAttachEpoch: raw.NewAttachEpoch, Result: resultMap})
}

func juicefsAttachmentStatePath(id string) string { return juicefsStatePath(juicefsAttachmentRoot, id) }

func writeJuiceFSAttachmentState(m *juicefsVolumeMount, state, recoveryErr string) error {
	if m == nil {
		return errors.New("JuiceFS attachment state has no mount")
	}
	m.mu.Lock()
	s := juicefsAttachmentState{
		Meta: m.meta, Generation: m.generation, VirtiofsPID: m.pid, VirtiofsStart: m.start,
		VirtiofsScope: m.scope, RootMountGeneration: m.rootMountGeneration,
		RecoveryState: state, RecoveryError: recoveryErr, UpdatedAt: time.Now().UTC(),
	}
	m.mu.Unlock()
	return writeJuiceFSJSON(juicefsAttachmentStatePath(m.meta.AttachmentID), s)
}

func writeJuiceFSAttachmentRecoveryState(state juicefsAttachmentState, recoveryState string) error {
	if state.Meta.AttachmentID == "" {
		return errors.New("JuiceFS attachment recovery state lacks identity")
	}
	state.RecoveryState, state.RecoveryError, state.UpdatedAt = recoveryState, "", time.Now().UTC()
	return writeJuiceFSJSON(juicefsAttachmentStatePath(state.Meta.AttachmentID), state)
}

func readJuiceFSAttachmentState(id string) (juicefsAttachmentState, error) {
	var state juicefsAttachmentState
	if err := readJuiceFSJSON(juicefsAttachmentStatePath(id), &state); err == nil && state.Meta.AttachmentID != "" {
		return state, nil
	}
	// The first development build persisted the metadata object directly.
	// Accept that one credential-free shape so an agent upgrade converges it,
	// rather than discarding an attachment that needs an explicit recovery.
	var legacy juicefsAttachmentMeta
	if err := readJuiceFSJSON(juicefsAttachmentStatePath(id), &legacy); err != nil {
		return juicefsAttachmentState{}, err
	}
	if legacy.AttachmentID == "" {
		return juicefsAttachmentState{}, errors.New("invalid JuiceFS attachment state")
	}
	return juicefsAttachmentState{Meta: legacy, Generation: 1, RecoveryState: "replay_required"}, nil
}

// juicefsPersistedAttachmentStates is the one safe inventory for the
// attachment state root.  Each attachment has a root-owned JSON record and a
// same-named plumbing directory containing exactly its bind-export mountpoint.
// A directory is therefore normal evidence, not corruption.  Conversely, a
// loose directory, symlink, unknown child, or an unpaired/mismatched record is
// ambiguous and must fence recovery/checkpoint admission rather than being
// ignored as an empty inventory.
func juicefsPersistedAttachmentStates() ([]juicefsAttachmentState, error) {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	states := make(map[string]juicefsAttachmentState, len(entries))
	dirs := make(map[string]struct{}, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		switch {
		case entry.IsDir():
			if validateSharedID("attachment_id", name) != nil {
				return nil, errors.New("JuiceFS attachment inventory has an invalid directory")
			}
			dirs[name] = struct{}{}
		case strings.HasSuffix(name, ".json"):
			id := strings.TrimSuffix(name, ".json")
			if validateSharedID("attachment_id", id) != nil {
				return nil, errors.New("JuiceFS attachment inventory has an invalid state identity")
			}
			state, err := readJuiceFSAttachmentState(id)
			if err != nil || state.Meta.AttachmentID != id || state.Meta.VolumeID == "" || state.Meta.OrganizationID == "" || state.Meta.SandboxID == "" {
				return nil, errors.New("JuiceFS attachment inventory state is unreadable")
			}
			states[id] = state
		default:
			return nil, errors.New("JuiceFS attachment inventory has an unsafe entry")
		}
	}
	for id, state := range states {
		if _, ok := dirs[id]; !ok {
			return nil, errors.New("JuiceFS attachment inventory state has no export directory")
		}
		base := filepath.Join(juicefsAttachmentRoot, id)
		info, err := os.Lstat(base)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return nil, errors.New("JuiceFS attachment inventory export directory is unsafe")
		}
		children, err := os.ReadDir(base)
		if err != nil {
			return nil, errors.New("JuiceFS attachment inventory export layout is unsafe")
		}
		seenExport := false
		for _, child := range children {
			switch child.Name() {
			case "export":
				if seenExport || !child.IsDir() || child.Type()&os.ModeSymlink != 0 {
					return nil, errors.New("JuiceFS attachment inventory export layout is unsafe")
				}
				seenExport = true
			case "virtiofsd.log":
				// The scoped daemon writes this exact host-owned log sibling. It
				// is not tenant data and is removed by juicefsRemoveAttachmentBase.
				info, err := child.Info()
				if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
					return nil, errors.New("JuiceFS attachment inventory transport log is unsafe")
				}
			default:
				return nil, errors.New("JuiceFS attachment inventory export layout is unsafe")
			}
		}
		if !seenExport {
			return nil, errors.New("JuiceFS attachment inventory export layout is unsafe")
		}
		_ = state // keep the record in the returned deterministic collection below.
	}
	for id := range dirs {
		if _, ok := states[id]; !ok {
			return nil, errors.New("JuiceFS attachment inventory export directory has no state")
		}
	}
	ids := make([]string, 0, len(states))
	for id := range states {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	result := make([]juicefsAttachmentState, 0, len(ids))
	for _, id := range ids {
		result = append(result, states[id])
	}
	return result, nil
}

func juicefsAttachmentInventoryGenerationMismatch(states []juicefsAttachmentState, generation string) (bool, string) {
	for _, state := range states {
		if state.RootMountGeneration == "" || state.RootMountGeneration != generation {
			return true, state.RootMountGeneration
		}
	}
	return false, ""
}

// juicefsMarkPersistedRWAttachmentsForIncident inventories durable desired
// attachment state, not only the in-memory virtiofs map. A root client can
// die after an export became inactive or while the agent is restarting; both
// cases can leave client-cached quota deltas that must enter the global repair
// epoch. The boolean is an explicit completeness proof: malformed/legacy
// generation state never becomes an implicit empty writer set.
func juicefsMarkPersistedRWAttachmentsForIncident(incidentID, previousRootGeneration string) bool {
	states, err := juicefsPersistedAttachmentStates()
	if err != nil {
		return false
	}
	complete := true
	for _, state := range states {
		if state.RootMountGeneration == "" {
			complete = false
			continue
		}
		if state.Meta.Mode != "rw" {
			continue
		}
		if err := juicefsMarkQuotaRepairRequiredForIncident(state.Meta, incidentID, state.RootMountGeneration); err != nil {
			complete = false
		}
	}
	return complete
}
func juicefsVolumeDir(c juicefsConfig, org, volume string) string {
	return filepath.Join(c.MountRoot, "orgs", org, "volumes", volume)
}
func juicefsLiveDir(c juicefsConfig, org, volume string) string {
	return filepath.Join(juicefsVolumeDir(c, org, volume), "live")
}
func juicefsVersionDir(c juicefsConfig, org, volume, snapshot string) string {
	return filepath.Join(juicefsVolumeDir(c, org, volume), "versions", snapshot)
}
func juicefsInternalPath(org, volume string) string {
	// Guest writes are confined to live. Versions and operation staging must
	// not consume or bypass the hard live quota, so the live directory—not the
	// volume container—is the JuiceFS enforcement boundary.
	return "/orgs/" + org + "/volumes/" + volume + "/live"
}

func juicefsVersionInternalPath(org, volume, snapshot string) string {
	return "/orgs/" + org + "/volumes/" + volume + "/versions/" + snapshot
}
func juicefsVolumeGeneration(m juicefsVolumeMeta) string {
	s := sha256.Sum256([]byte(m.NamespaceFingerprint + "\x00" + m.OrganizationID + "\x00" + m.VolumeID + "\x00" + strconv.FormatInt(m.QuotaBytes, 10) + "\x00" + strconv.FormatInt(m.InodeQuota, 10)))
	return hex.EncodeToString(s[:])
}
func juicefsSummaryRow(c juicefsConfig, path string) ([]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	out, err := juicefsCommand(ctx, c, "summary", "--strict", "--csv", "--depth", "0", path)
	if err != nil {
		return nil, err
	}
	rows, err := csv.NewReader(strings.NewReader(string(out))).ReadAll()
	if err != nil || len(rows) != 2 || len(rows[1]) != 4 {
		return nil, errors.New("invalid JuiceFS summary verification")
	}
	return rows[1][1:], nil
}

// juicefsSummaryRootInodes/juicefsSummaryRootBytes are the accounting
// `juicefs summary --depth 0 <path>` always attributes to <path> itself, not
// its contents: one directory inode, and that inode's own (fixed 4 KiB)
// entry. Every caller that turns a summary row into a "logical usage"
// number the control plane can see -- volume usage, a Git project's usage,
// a repaired quota's logical usage, a checkpoint's logical usage -- must
// subtract these, and must all subtract the SAME constants: reported usage
// disagreeing by exactly one directory between two of these surfaces would
// be strictly worse than the uniform one-directory overcount every one of
// them has always had.
const (
	juicefsSummaryRootInodes = 1
	juicefsSummaryRootBytes  = int64(4096)
)

// juicefsSummaryLogicalUsage turns a raw summary row (bytes, dirs, files)
// into the logical usage attributable to a directory's CONTENTS, per
// juicefsSummaryRootInodes/juicefsSummaryRootBytes above. Floored at zero so
// a genuinely empty directory can never report negative usage.
func juicefsSummaryLogicalUsage(row []string) (logicalBytes, inodes int64, err error) {
	if len(row) != 3 {
		return 0, 0, errors.New("invalid JuiceFS summary row")
	}
	rawBytes, e := strconv.ParseInt(row[0], 10, 64)
	if e != nil || rawBytes < 0 {
		return 0, 0, errors.New("JuiceFS usage bytes are invalid")
	}
	dirs, e := strconv.ParseInt(row[1], 10, 64)
	if e != nil || dirs < 0 {
		return 0, 0, errors.New("JuiceFS usage directories are invalid")
	}
	files, e := strconv.ParseInt(row[2], 10, 64)
	if e != nil || files < 0 || dirs > int64(^uint64(0)>>1)-files {
		return 0, 0, errors.New("JuiceFS usage files are invalid")
	}
	logicalBytes = rawBytes - juicefsSummaryRootBytes
	if logicalBytes < 0 {
		logicalBytes = 0
	}
	inodes = dirs + files - juicefsSummaryRootInodes
	if inodes < 0 {
		inodes = 0
	}
	return logicalBytes, inodes, nil
}

// validateJuiceFSGitWorkspaceAttachment fails closed on any attachment that
// claims a Git workspace identity without being one. The declaration is only
// ever honoured for the exact `workspaces/<id>` subpath the control plane
// derives from the workspace ID, and only for a writable export: nothing else
// may reach the workspace-creating attach branch.
func validateJuiceFSGitWorkspaceAttachment(meta juicefsAttachmentMeta) error {
	if meta.GitWorkspaceID == "" {
		return nil
	}
	if err := validateSharedID("git_workspace_id", meta.GitWorkspaceID); err != nil {
		return err
	}
	if meta.Subpath != "workspaces/"+meta.GitWorkspaceID {
		return errors.New("JuiceFS Git workspace attachment subpath does not match its workspace identity")
	}
	if meta.Mode != "rw" {
		return errors.New("JuiceFS Git workspace attachment must be writable")
	}
	return nil
}

func validateJuiceFSIDs(values map[string]string) error {
	for label, v := range values {
		if err := validateSharedID(label, v); err != nil {
			return err
		}
	}
	return nil
}
func validateJuiceFSNamespace(c juicefsConfig, wanted string) error {
	got, err := juicefsConfigFingerprint(c)
	if err != nil || wanted == "" || wanted != got {
		return errors.New("JuiceFS host namespace capability is stale or mismatched")
	}
	return nil
}

// errJuiceFSHostMountUnhealthy is a PRECONDITION refusal, not an outcome. It is
// returned before a command touches the filesystem, so nothing was created,
// resized, cloned, attached or deleted, and the very next attempt can succeed.
//
// It was reported to the control plane as an ordinary failure, and every
// JuiceFS command carries maxAttempts=1 — so a root mount that was briefly
// unhealthy under load permanently failed the creates and resizes that happened
// to land in the blip. Observed on the two-host rig: two creates and one resize
// went to state=failed with juicefs_host_command_failed and nothing ever
// retried them. See the completion path in main.go, which now reports this as
// `retryable` so the control plane replays the same operation identity.
var errJuiceFSHostMountUnhealthy = errors.New("JuiceFS host mount is not healthy")

func juicefsReady(c juicefsConfig, wanted string) error {
	if err := validateJuiceFSNamespace(c, wanted); err != nil {
		return err
	}
	if !juicefsRuntimeHealthy(c) {
		return errJuiceFSHostMountUnhealthy
	}
	return nil
}

// juicefsTransientHostRefusal reports whether a failed JuiceFS command was
// refused by a precondition that changed nothing on the filesystem and can be
// satisfied on the next attempt.
//
// It reads BOTH the typed error and the gated message, because most handlers
// set only the message (see juicefsHostFailureDiagnosis). A namespace
// mismatch is deliberately NOT in this class: that host is wrong for this
// volume until an operator changes something, and replaying it forever would
// hide a real misconfiguration behind an infinite retry.
func juicefsTransientHostRefusal(errMsg string, opErr error) bool {
	if errors.Is(opErr, errJuiceFSHostMountUnhealthy) {
		return true
	}
	return errMsg == errJuiceFSHostMountUnhealthy.Error()
}

// juicefsTransientRefusalError is all the control plane sees for the class
// above. It names the class and the required action, and carries no path, URL,
// bucket, tenant id or command output.
const juicefsTransientRefusalError = "JuiceFS host storage was momentarily unavailable; replay the same operation"

type juicefsBootstrapCommandState struct {
	OperationID       string    `json:"operationId"`
	LeaseID           string    `json:"leaseId"`
	Fingerprint       string    `json:"bootstrapFingerprint"`
	ConfigFingerprint string    `json:"configFingerprint,omitempty"`
	State             string    `json:"state"`
	UUID              string    `json:"uuid,omitempty"`
	UpdatedAt         time.Time `json:"updatedAt"`
}

// This marker is accepted only for replaying a retained join owner. It never
// authorizes starting or replacing a mount: a fenced or recovering host is a
// hard refusal, and the existing mount must survive fresh dependency probes.
type juicefsJoinRecoveryContext struct {
	RetainedOwner bool `json:"retainedOwner"`
}

func (p juicefsJoinRecoveryContext) validate(c juicefsConfig) error {
	_, err := p.validateWitness(c)
	return err
}

func (p juicefsJoinRecoveryContext) validateWitness(c juicefsConfig) (string, error) {
	if !p.RetainedOwner {
		return "", errors.New("invalid retained JuiceFS join recovery marker")
	}
	juicefsRootMountState.Lock()
	fenced, recovering := juicefsRootMountState.fenced, juicefsRootMountState.recovering
	juicefsRootMountState.Unlock()
	if fenced || recovering {
		return "", errors.New("JuiceFS retained join recovery requires an unfenced stable host")
	}
	before, err := juicefsMountGenerationProbe(c)
	if err != nil || before == "" {
		return "", errors.New("JuiceFS retained join recovery mount generation is unavailable")
	}
	if !juicefsRuntimeHealthyUnfencedFresh(c) {
		return "", errors.New("JuiceFS join recovery readback is not healthy")
	}
	after, err := juicefsMountGenerationProbe(c)
	if err != nil || after == "" || after != before {
		return "", errors.New("JuiceFS retained join recovery mount generation changed")
	}
	juicefsRootMountState.Lock()
	fenced, recovering = juicefsRootMountState.fenced, juicefsRootMountState.recovering
	juicefsRootMountState.Unlock()
	if fenced || recovering {
		return "", errors.New("JuiceFS retained join recovery fence changed")
	}
	return after, nil
}

// writeReady holds the root-state lock only while re-reading the local mount
// witness and fsyncing the retained journal. Fresh metadata/object probes have
// already completed outside that lock. This closes the fence/write TOCTOU: a
// root recovery cannot set its fence between the final witness and durable
// ready evidence, including a retry after the previous receipt fsync failed.
func (p juicefsJoinRecoveryContext) writeReady(c juicefsConfig, witness, statePath string, prior *juicefsBootstrapCommandState) error {
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	if juicefsRootMountState.fenced || juicefsRootMountState.recovering {
		return errors.New("JuiceFS retained join recovery fence changed")
	}
	current, err := juicefsMountGenerationProbe(c)
	if err != nil || current == "" || current != witness {
		return errors.New("JuiceFS retained join recovery mount generation changed")
	}
	prior.State, prior.UpdatedAt = "ready", time.Now().UTC()
	if err := writeJuiceFSJSON(statePath, *prior); err != nil {
		return juicefsPostEffectUncertain("join recovery durable evidence", err)
	}
	return nil
}

var juicefsBootstrapCommandPath = func() string { return "/var/lib/platinum/juicefs/bootstrap-command.json" }

var juicefsJoinCommandStatePath = func() string { return "/var/lib/platinum/juicefs/join-command.json" }
var juicefsJoinConfigFromEnv = juicefsConfigFromEnv
var juicefsJoinRecoveryWriteReceipt = juicefsWriteOperationReceipt

func juicefsBootstrapScriptEnv() []string {
	env := make([]string, 0, len(os.Environ())+1)
	for _, entry := range os.Environ() {
		if !strings.HasPrefix(entry, "PT_JUICEFS_BOOTSTRAP_OWNER=") {
			env = append(env, entry)
		}
	}
	return append(env, "PT_JUICEFS_BOOTSTRAP_OWNER=1")
}

// juicefsBootstrapAdoptable is intentionally stricter than a stale local
// lease: only a root-only identity produced by `juicefs config` verification
// can permit adoption after the CP's full-fingerprint migration. In
// particular, an absent/unreadable identity remains a hard refusal, so this
// helper can never turn a lease takeover into a second formatter.
func juicefsBootstrapAdoptable(c juicefsConfig, expectedFingerprint string, identity juicefsBootstrapIdentity) bool {
	return expectedFingerprint != "" && identity.Name == c.FilesystemName && identity.UUID != "" && c.FilesystemUUID == identity.UUID && identity.ConfigFingerprint == expectedFingerprint
}

// bootstrapJuiceFS is deliberately accepted before juicefsVolumeV is healthy:
// a newly provisioned host must register at v0 to receive the CP's one
// lease-bound bootstrap command. The carrier itself is always owner=0, so a
// deploy to many hosts cannot accidentally authorize many formatters.
func bootstrapJuiceFS(operationID, leaseID, expectedFingerprint string) (map[string]any, error) {
	if err := validateJuiceFSIDs(map[string]string{"operation_id": operationID, "bootstrap_lease_id": leaseID}); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return nil, err
	}
	if os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" || os.Getenv("PT_JUICEFS_BOOTSTRAP_OWNER") != "0" {
		return nil, errors.New("JuiceFS bootstrap command requires an enabled Development carrier with owner=0")
	}
	actualFingerprint, err := juicefsBootstrapFingerprint(c)
	if err != nil || expectedFingerprint == "" || expectedFingerprint != actualFingerprint {
		return nil, errors.New("JuiceFS bootstrap lease fingerprint is stale or mismatched")
	}
	var prior juicefsBootstrapCommandState
	adopting := false
	if err := readJuiceFSJSON(juicefsBootstrapCommandPath(), &prior); err == nil {
		if prior.OperationID != operationID || prior.LeaseID != leaseID || prior.Fingerprint != expectedFingerprint {
			// Migration 0079 deliberately invalidates legacy CP readiness rows
			// that lack the full mount fingerprint.  The durable old host lease
			// must not wedge a newly leased same-owner bootstrap: adopt only an
			// already-formatted filesystem that the root-only identity and current
			// carrier prove exact. The script below sees config first and therefore
			// cannot format on this adoption path.
			identity, identityErr := readJuiceFSBootstrapIdentity()
			if identityErr != nil || !juicefsBootstrapAdoptable(c, expectedFingerprint, identity) {
				return nil, errors.New("a different JuiceFS bootstrap lease is recorded without an adoptable verified filesystem")
			}
			adopting = true
		}
	} else if !os.IsNotExist(err) {
		return nil, errors.New("JuiceFS bootstrap command state is unreadable")
	}
	state := "formatting"
	if adopting {
		state = "adopting"
	}
	intent := juicefsBootstrapCommandState{OperationID: operationID, LeaseID: leaseID, Fingerprint: expectedFingerprint, State: state, UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsBootstrapCommandPath(), intent); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	cmd := exec.CommandContext(ctx, "/opt/platinum/infra/scripts/juicefs-bootstrap.sh")
	cmd.Env = juicefsBootstrapScriptEnv()
	// Keep the script's own diagnosis. cmd.Run() with a nil Stdout/Stderr sends
	// both to /dev/null, so every refusal the script is careful to explain --
	// wrong bucket, prefix that is not the filesystem name, CA digest mismatch,
	// not the designated owner -- reached the operator as a bare "JuiceFS
	// command failed" with nothing to act on. The script already redacts
	// credentials through juicefs-safe-log.sh; bound the text so a runaway
	// stream cannot become the log.
	var scriptOutput bytes.Buffer
	cmd.Stdout, cmd.Stderr = &scriptOutput, &scriptOutput
	if err := cmd.Run(); err != nil {
		cancel()
		if detail := strings.TrimSpace(scriptOutput.String()); detail != "" {
			const maxDetail = 2048
			if len(detail) > maxDetail {
				detail = detail[len(detail)-maxDetail:]
			}
			err = fmt.Errorf("%w: %s", err, detail)
		}
		// Formatting may have completed before the launcher lost its response.
		// The lease-bound command state plus bootstrap.json are the status
		// reconstruction authority; never terminalize that edge as failed.
		return nil, juicefsPostEffectUncertain("bootstrap format", err)
	}
	if err := juicefsSystemctl(ctx, "start", "platinum-juicefs-mount.service"); err != nil {
		cancel()
		return nil, juicefsPostEffectUncertain("bootstrap mount start", err)
	}
	cancel()
	// Re-read configuration so an initially UUID-less carrier adopts the
	// verified root-only bootstrap identity before capability v1 is emitted.
	c, err = juicefsConfigFromEnv()
	if err != nil {
		return nil, juicefsPostEffectUncertain("bootstrap configuration readback", err)
	}
	if err := juicefsAwaitMountReady(c, juicefsMountReadyDeadline, juicefsMountReadyPollInterval); err != nil {
		return nil, juicefsPostEffectUncertain("bootstrap mount health", err)
	}
	intent.State, intent.UUID, intent.UpdatedAt = "ready", c.FilesystemUUID, time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsBootstrapCommandPath(), intent); err != nil {
		return nil, juicefsPostEffectUncertain("bootstrap durable evidence", err)
	}
	configFingerprint, err := juicefsConfigFingerprint(c)
	if err != nil {
		return nil, juicefsPostEffectUncertain("bootstrap configuration readback", err)
	}
	storageIdentityHash, err := juicefsStorageIdentityHash(c)
	if err != nil {
		return nil, juicefsPostEffectUncertain("bootstrap storage identity readback", err)
	}
	return map[string]any{"filesystemUuid": c.FilesystemUUID, "bootstrapConfigFingerprint": actualFingerprint, "configFingerprint": configFingerprint, "storageIdentityHash": storageIdentityHash}, nil
}

// joinJuiceFS is the non-formatting counterpart to bootstrap. A new or
// upgraded compatible host begins at v0, then receives this CP-directed
// command after the single bootstrap lease is ready. Its carrier remains
// owner=0 and the script is invoked without an override, so an absent metadata
// filesystem can never be created by join.
func joinJuiceFS(operationID, expectedUUID, expectedFingerprint, expectedConfigFingerprint string, recovery *juicefsJoinRecoveryContext) (map[string]any, error) {
	if err := validateJuiceFSIDs(map[string]string{"operation_id": operationID}); err != nil {
		return nil, err
	}
	if expectedUUID == "" || strings.ContainsAny(expectedUUID, "\r\n\x00") {
		return nil, errors.New("JuiceFS join requires an expected filesystem UUID")
	}
	if len(expectedConfigFingerprint) != 64 || strings.ContainsAny(expectedConfigFingerprint, "\r\n\x00") {
		return nil, errors.New("JuiceFS join requires the expected configuration fingerprint")
	}
	c, err := juicefsJoinConfigFromEnv()
	if err != nil {
		return nil, err
	}
	var recoveryWitness string
	if recovery != nil {
		var recoveryErr error
		if recoveryWitness, recoveryErr = recovery.validateWitness(c); recoveryErr != nil {
			return nil, recoveryErr
		}
	}
	if os.Getenv("PT_JUICEFS_VOLUMES_ENABLED") != "1" || os.Getenv("PT_JUICEFS_BOOTSTRAP_OWNER") != "0" {
		return nil, errors.New("JuiceFS join requires an enabled Development non-owner carrier")
	}
	actualFingerprint, err := juicefsBootstrapFingerprint(c)
	if err != nil || expectedFingerprint == "" || expectedFingerprint != actualFingerprint {
		return nil, errors.New("JuiceFS join bootstrap fingerprint is stale or mismatched")
	}
	statePath := juicefsJoinCommandStatePath()
	var prior juicefsBootstrapCommandState
	priorErr := readJuiceFSJSON(statePath, &prior)
	// A differing operation id and a differing filesystem identity are not the
	// same event, and collapsing them locked a healthy host out for good. The
	// operation id is a control-plane idempotency token: CP mints a fresh
	// `jfenroll_<ulid>` whenever it has no enrollment row, so losing that row
	// for a host that is already joined leaves the host refusing every future
	// join under the new token while CP waits for a receipt that can never
	// arrive. Observed on the rig: a host mounted, healthy and serving at v3,
	// whose durable journal read `ready` with this filesystem's exact UUID and
	// both fingerprints, refused 11 consecutive joins.
	//
	// Adopt the new token when the identity that actually matters is unchanged
	// -- same bootstrap fingerprint, same config fingerprint, same filesystem
	// UUID, and a journal that already reached `ready`. Nothing is reformatted
	// or remounted; only the token is re-stamped, and the join then proceeds
	// through the same fresh readbacks as any other, producing the receipt CP
	// needs. Any genuine identity difference still refuses below.
	if priorErr == nil && prior.OperationID != operationID && prior.State == "ready" &&
		prior.Fingerprint == expectedFingerprint && prior.ConfigFingerprint == expectedConfigFingerprint &&
		prior.UUID != "" && prior.UUID == expectedUUID {
		adopted := prior
		adopted.OperationID, adopted.UpdatedAt = operationID, time.Now().UTC()
		if err := writeJuiceFSJSON(statePath, adopted); err != nil {
			return nil, err
		}
		log.Printf("[juicefs] adopted a re-issued join operation id for an already-joined host (journal state %q, identity unchanged)", prior.State)
		prior = adopted
	}
	if priorErr == nil && (prior.OperationID != operationID || prior.Fingerprint != expectedFingerprint || prior.ConfigFingerprint != expectedConfigFingerprint || (prior.UUID != "" && prior.UUID != expectedUUID)) {
		return nil, errors.New("JuiceFS join replay conflicts with durable host identity")
	} else if priorErr != nil && !os.IsNotExist(priorErr) {
		return nil, priorErr
	}
	if recovery != nil {
		// A crash can land after the physical readback and durable local state
		// write but before the operation receipt fsync.  `ready` is not itself a
		// success shortcut: the exact recovery context and all fresh readbacks
		// below are still required before this redelivery may promote its receipt.
		if (prior.State != "joining" && prior.State != "ready") || prior.OperationID != operationID || prior.UUID != expectedUUID {
			return nil, errors.New("JuiceFS join recovery journal is not the retained operation")
		}
		if c.FilesystemUUID != expectedUUID {
			return nil, errors.New("JuiceFS join recovery filesystem identity differs")
		}
		configFingerprint, err := juicefsConfigFingerprint(c)
		if err != nil || configFingerprint != expectedConfigFingerprint {
			return nil, errors.New("JuiceFS join recovery configuration readback differs")
		}
		storageIdentityHash, err := juicefsStorageIdentityHash(c)
		if err != nil {
			return nil, errors.New("JuiceFS join recovery storage identity readback failed")
		}
		if err := recovery.writeReady(c, recoveryWitness, statePath, &prior); err != nil {
			return nil, err
		}
		return map[string]any{"filesystemUuid": c.FilesystemUUID, "bootstrapConfigFingerprint": expectedFingerprint, "configFingerprint": configFingerprint, "storageIdentityHash": storageIdentityHash, "recoveredRetainedOwner": true}, nil
	}
	intent := juicefsBootstrapCommandState{OperationID: operationID, Fingerprint: expectedFingerprint, ConfigFingerprint: expectedConfigFingerprint, UUID: expectedUUID, State: "joining", UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(statePath, intent); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/opt/platinum/infra/scripts/juicefs-bootstrap.sh")
	cmd.Env = os.Environ() // owner=0: script verifies existing config and refuses format.
	if err := cmd.Run(); err != nil {
		return nil, juicefsPostEffectUncertain("join metadata verification", err)
	}
	c, err = juicefsConfigFromEnv()
	if err != nil || c.FilesystemUUID != expectedUUID {
		return nil, juicefsPostEffectUncertain("join filesystem identity readback", errors.New("JuiceFS join discovered filesystem identity differs from CP bootstrap"))
	}
	if err := juicefsSystemctl(ctx, "start", "platinum-juicefs-mount.service"); err != nil {
		return nil, juicefsPostEffectUncertain("join mount start", err)
	}
	if err := juicefsAwaitMountReady(c, juicefsMountReadyDeadline, juicefsMountReadyPollInterval); err != nil {
		return nil, juicefsPostEffectUncertain("join mount health", err)
	}
	configFingerprint, err := juicefsConfigFingerprint(c)
	if err != nil || configFingerprint != expectedConfigFingerprint {
		return nil, juicefsPostEffectUncertain("join configuration readback", errors.New("JuiceFS join final configuration fingerprint differs from CP bootstrap"))
	}
	intent.State, intent.UpdatedAt = "ready", time.Now().UTC()
	if err := writeJuiceFSJSON(statePath, intent); err != nil {
		return nil, juicefsPostEffectUncertain("join durable evidence", err)
	}
	storageIdentityHash, err := juicefsStorageIdentityHash(c)
	if err != nil {
		return nil, juicefsPostEffectUncertain("join storage identity readback", err)
	}
	return map[string]any{"filesystemUuid": c.FilesystemUUID, "bootstrapConfigFingerprint": actualFingerprint, "configFingerprint": configFingerprint, "storageIdentityHash": storageIdentityHash}, nil
}

// juicefsCommandFailureClass is a small, bounded taxonomy of juicefs CLI
// failures. It exists so a caller can distinguish "the target path does not
// resolve" (expected once its owning directory is gone) from every other
// command/metadata failure, without the raw CLI output -- which can carry a
// canonical path -- ever reaching a log line or the control plane. Collapsing
// every failure to one generic error made "cannot be verified" and "verified
// absent" indistinguishable, which is what left skip-trash quota readbacks
// permanently uncertain after their target was legitimately removed.
type juicefsCommandFailureClass int

const (
	juicefsCommandFailureUnknown juicefsCommandFailureClass = iota
	juicefsCommandFailureNotFound
)

// juicefsClassifyCommandFailure inspects only whether the combined CLI
// output matches a bounded set of known "path does not resolve" phrasings.
// It never returns, logs, or otherwise retains the output itself -- only the
// coarse two-value classification leaves this function.
func juicefsClassifyCommandFailure(out []byte) juicefsCommandFailureClass {
	lower := strings.ToLower(string(out))
	for _, marker := range []string{
		"no such file or directory",
		"no such file",
		"not found",
		"does not exist",
		"no entry",
		"invalid path",
	} {
		if strings.Contains(lower, marker) {
			return juicefsCommandFailureNotFound
		}
	}
	return juicefsCommandFailureUnknown
}

// juicefsCommandError is the one typed, bounded error juicefsCommand ever
// returns. Its Error() string is fixed and small by construction -- exactly
// like the untyped error it replaces -- so every existing "never forward
// err.Error() from a volume.juicefs_* command" guarantee still holds; only
// the class is new, and it is reachable solely through
// juicefsCommandFailureIsNotFound for callers that need it.
type juicefsCommandError struct {
	class juicefsCommandFailureClass
}

func (e *juicefsCommandError) Error() string {
	if e.class == juicefsCommandFailureNotFound {
		return "JuiceFS command failed: target path could not be resolved (inspect root-only JuiceFS service logs)"
	}
	return "JuiceFS command failed (inspect root-only JuiceFS service logs)"
}

// juicefsCommandFailureIsNotFound reports whether a juicefsCommand failure
// was classified as an unresolvable target path.
func juicefsCommandFailureIsNotFound(err error) bool {
	var ce *juicefsCommandError
	return errors.As(err, &ce) && ce.class == juicefsCommandFailureNotFound
}

func juicefsCommand(ctx context.Context, c juicefsConfig, args ...string) ([]byte, error) {
	started := time.Now()
	juicefsMetricCounters.metadataOps.Add(1)
	cmd := exec.CommandContext(ctx, "juicefs", args...)
	password, passwordErr := juicefsRootOnlyFile(c.MetaPasswordFile)
	if passwordErr != nil {
		juicefsMetricCounters.metadataErrors.Add(1)
		return nil, errors.New("JuiceFS metadata password file is unavailable")
	}
	// JuiceFS documents META_PASSWORD, ACCESS_KEY/SECRET_KEY and AWS_REGION as the supported
	// non-argv credentials/region mechanism.  The process is host-root-only and
	// has a deliberately tiny environment; neither value is logged, persisted,
	// included in a host command, or exposed to a guest.
	cmd.Env = append(sharedVolumeProcessEnv(), "META_PASSWORD="+string(password), "ACCESS_KEY="+c.AccessKey, "SECRET_KEY="+c.SecretKey, "AWS_REGION="+c.Region, "AWS_DEFAULT_REGION="+c.Region)
	// Successful machine-readable payloads must not include diagnostic stderr.
	// In particular an empty quota-list stdout is meaningful metadata evidence,
	// while logs alone (including provider details) are not a parsed payload.
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	if err != nil {
		juicefsMetricCounters.metadataErrors.Add(1)
		return nil, &juicefsCommandError{class: juicefsClassifyCommandFailure(append(stdout.Bytes(), stderr.Bytes()...))}
	}
	if elapsed := time.Since(started).Microseconds(); elapsed > 0 {
		juicefsMetricCounters.metadataLatencyMicros.Add(uint64(elapsed))
	}
	return stdout.Bytes(), nil
}

type juicefsQuotaObservation struct {
	QuotaBytes int64
	InodeQuota int64
	UsedBytes  int64
	UsedInodes int64
}

// juicefsQuotaRecoveryState is a root-only, per-volume recovery fence.  The
// fence is written before a changed/lost root FUSE generation is allowed to
// rebuild guest exports.  A local host cannot prove that an arbitrary remote
// client has quiesced, so only the CP's write-lock lease can drive repair.
// State is retained after success as receipt reconstruction evidence; only a
// CP receipt-proven `acknowledged` state permits a subsequent RW attach.
type juicefsQuotaRecoveryState struct {
	VolumeID               string    `json:"volumeId"`
	OrganizationID         string    `json:"organizationId"`
	NamespaceFingerprint   string    `json:"namespaceFingerprint"`
	VolumeGeneration       string    `json:"volumeGeneration"`
	QuotaBytes             int64     `json:"quotaBytes"`
	InodeQuota             int64     `json:"inodeQuota"`
	LogicalBytes           int64     `json:"logicalBytes,omitempty"`
	LogicalInodes          int64     `json:"logicalInodes,omitempty"`
	OperationID            string    `json:"operationId,omitempty"`
	AckOperationID         string    `json:"ackOperationId,omitempty"`
	QuotaRepairLeaseID     string    `json:"quotaRepairLeaseId,omitempty"`
	QuotaRepairIncidentID  string    `json:"quotaRepairIncidentId,omitempty"`
	AgentGeneration        string    `json:"agentGeneration,omitempty"`
	PreviousRootGeneration string    `json:"previousRootGeneration,omitempty"`
	RootGeneration         string    `json:"rootGeneration,omitempty"`
	State                  string    `json:"state"`
	UpdatedAt              time.Time `json:"updatedAt"`
}

func juicefsQuotaRecoveryStatePath(volumeID string) string {
	return juicefsStatePath(juicefsQuotaRecoveryStateRoot, volumeID)
}

func juicefsOpaqueRecoveryIncident(previousRootGeneration string) string {
	// The raw mountinfo tuple never leaves root-only state.  A random-looking
	// incident identifier is sufficient for replay fencing, not an auth secret.
	s := sha256.Sum256([]byte(juicefsAgentRecoveryGeneration + "\x00" + previousRootGeneration + "\x00" + strconv.FormatInt(time.Now().UTC().UnixNano(), 10)))
	return hex.EncodeToString(s[:])
}

func juicefsPublicRootGeneration(generation string) string {
	first, _, _ := strings.Cut(generation, "\x00")
	if first == "" {
		return "0"
	}
	for _, r := range first {
		if r < '0' || r > '9' {
			return "0"
		}
	}
	return first
}

func juicefsReadQuotaRecoveryState(volumeID string) (juicefsQuotaRecoveryState, error) {
	var state juicefsQuotaRecoveryState
	if err := readJuiceFSJSON(juicefsQuotaRecoveryStatePath(volumeID), &state); err != nil {
		return juicefsQuotaRecoveryState{}, err
	}
	if state.VolumeID != volumeID || state.OrganizationID == "" || state.NamespaceFingerprint == "" || state.State == "" {
		return juicefsQuotaRecoveryState{}, errors.New("invalid JuiceFS quota recovery state")
	}
	return state, nil
}

func juicefsQuotaRecoveryManifestForIncident(incidentID string) (int64, string, bool) {
	entries, err := os.ReadDir(juicefsQuotaRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			count, digest := juicefsRecoveryManifestDigest(nil)
			return count, digest, true
		}
		return 0, "", false
	}
	items := make([]string, 0, len(entries))
	complete := true
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return 0, "", false
		}
		state, err := juicefsReadQuotaRecoveryState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			return 0, "", false
		}
		if state.State == "acknowledged" {
			continue
		}
		if state.QuotaRepairIncidentID != incidentID || (state.State != "required" && state.State != "repairing" && state.State != "ready" && state.State != "manual_required") {
			complete = false
			continue
		}
		items = append(items, strings.Join([]string{state.VolumeID, state.OrganizationID, state.VolumeGeneration, strconv.FormatInt(state.QuotaBytes, 10), strconv.FormatInt(state.InodeQuota, 10), state.QuotaRepairIncidentID, state.State}, "\x00"))
	}
	count, digest := juicefsRecoveryManifestDigest(items)
	return count, digest, complete && count <= 100
}

func juicefsQuotaRecoveryMatches(state juicefsQuotaRecoveryState, p juicefsVolumeRequest) bool {
	return state.VolumeID == p.VolumeID && state.OrganizationID == p.OrganizationID &&
		state.NamespaceFingerprint == p.NamespaceFingerprint
}

func juicefsQuotaRepairIdentityMatches(state juicefsQuotaRecoveryState, p juicefsQuotaRepairRequest) bool {
	return juicefsQuotaRecoveryMatches(state, p.juicefsVolumeRequest) &&
		state.VolumeGeneration == p.VolumeGeneration && state.QuotaBytes == p.QuotaBytes && state.InodeQuota == p.InodeQuota &&
		state.QuotaRepairIncidentID == p.QuotaRepairIncidentID
}

func juicefsMarkQuotaRepairRequiredForIncident(meta juicefsAttachmentMeta, incidentID, previousRootGeneration string) error {
	if meta.Mode != "rw" {
		return nil
	}
	if err := validateJuiceFSIDs(map[string]string{"volume_id": meta.VolumeID, "organization_id": meta.OrganizationID}); err != nil {
		return err
	}
	if meta.NamespaceFingerprint == "" || meta.VolumeGeneration == "" || meta.QuotaBytes < 1<<30 || meta.QuotaBytes%(1<<30) != 0 || meta.InodeQuota < 1 {
		return errors.New("invalid JuiceFS RW attachment quota recovery identity")
	}
	p := juicefsVolumeRequest{VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID, NamespaceFingerprint: meta.NamespaceFingerprint, VolumeGeneration: meta.VolumeGeneration, QuotaBytes: meta.QuotaBytes, InodeQuota: meta.InodeQuota}
	unlock := juicefsQuotaRecoveryLeafLock(meta.VolumeID)
	defer unlock()
	path := juicefsQuotaRecoveryStatePath(meta.VolumeID)
	if prior, err := juicefsReadQuotaRecoveryState(meta.VolumeID); err == nil {
		if !juicefsQuotaRecoveryMatches(prior, p) {
			return errors.New("JuiceFS quota recovery fence conflicts with volume identity")
		}
		if prior.State == "repairing" || prior.State == "manual_required" {
			return nil
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	return writeJuiceFSJSON(path, juicefsQuotaRecoveryState{
		VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID, NamespaceFingerprint: meta.NamespaceFingerprint,
		VolumeGeneration: meta.VolumeGeneration, QuotaBytes: meta.QuotaBytes, InodeQuota: meta.InodeQuota,
		QuotaRepairIncidentID: incidentID, AgentGeneration: juicefsAgentRecoveryGeneration,
		PreviousRootGeneration: previousRootGeneration, State: "required", UpdatedAt: time.Now().UTC(),
	})
}

func juicefsMarkQuotaRepairRequired(meta juicefsAttachmentMeta) error {
	return juicefsMarkQuotaRepairRequiredForIncident(meta, juicefsOpaqueRecoveryIncident(meta.AttachmentID), "0")
}

func juicefsSetQuotaRecoveryRootGeneration(incidentID, rootGeneration string) error {
	entries, err := os.ReadDir(juicefsQuotaRecoveryStateRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		volumeID := strings.TrimSuffix(entry.Name(), ".json")
		unlock := juicefsQuotaRecoveryLeafLock(volumeID)
		state, err := juicefsReadQuotaRecoveryState(volumeID)
		if err != nil {
			unlock()
			return err
		}
		if state.QuotaRepairIncidentID != incidentID || state.State == "acknowledged" {
			unlock()
			continue
		}
		// Snapshot immutable identity before potentially slow metadata I/O. Do
		// not hold the leaf while querying the live client; a new incident may
		// legitimately arrive, and is rechecked below before any write.
		before := state
		unlock()
		// Attachment JSON is cache/evidence only and may predate an online
		// resize. Once the restarted root client is positively healthy, the
		// canonical live quota is authoritative. Never report stale attachment
		// limits to CP as a repair fence.
		c, configErr := juicefsConfigFromEnv()
		if configErr != nil || validateJuiceFSNamespace(c, state.NamespaceFingerprint) != nil {
			return errors.New("JuiceFS quota-recovery namespace is unavailable")
		}
		observation, quotaErr := juicefsQuotaObservationFor(c, state.OrganizationID, state.VolumeID)
		if quotaErr != nil || observation.QuotaBytes < 1<<30 || observation.InodeQuota < 1 {
			return errors.New("JuiceFS quota-recovery canonical quota is unavailable")
		}
		unlock = juicefsQuotaRecoveryLeafLock(volumeID)
		if err := juicefsCommitQuotaRecoveryObservationLocked(volumeID, before, rootGeneration, observation); err != nil {
			unlock()
			return err
		}
		unlock()
	}
	return nil
}

// juicefsCommitQuotaRecoveryObservationLocked is the post-observation CAS;
// callers hold this volume's quota leaf. Keeping it small makes stale-observer
// behavior directly testable without a live metadata client.
func juicefsCommitQuotaRecoveryObservationLocked(volumeID string, before juicefsQuotaRecoveryState, rootGeneration string, observation juicefsQuotaObservation) error {
	current, err := juicefsReadQuotaRecoveryState(volumeID)
	// This is a full revision CAS, not merely an identity comparison. An earlier
	// observer must never overwrite a newer root generation, lease, operation
	// receipt, quota observation, or timestamp from the same incident.
	if err != nil || current != before {
		return errors.New("JuiceFS quota-recovery state changed during canonical observation")
	}
	current.QuotaBytes, current.InodeQuota = observation.QuotaBytes, observation.InodeQuota
	current.RootGeneration, current.UpdatedAt = rootGeneration, time.Now().UTC()
	return writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(volumeID), current)
}

func juicefsRWAttachQuotaRepairClear(meta juicefsAttachmentMeta) error {
	if meta.Mode != "rw" {
		return nil
	}
	state, err := juicefsReadQuotaRecoveryState(meta.VolumeID)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return errors.New("JuiceFS quota recovery state is unreadable")
	}
	p := juicefsVolumeRequest{VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID, NamespaceFingerprint: meta.NamespaceFingerprint}
	if !juicefsQuotaRecoveryMatches(state, p) {
		return errors.New("JuiceFS quota recovery state conflicts with attachment identity")
	}
	if state.State != "acknowledged" {
		return errors.New("JuiceFS RW attachment is fenced pending durable quota repair")
	}
	return nil
}

// juicefsVolumeHasPersistedRWAttachment proves a repair host has no local RW
// export or desired RW export left to write during `quota check --repair`.
// CP must make the equivalent proof across compatible hosts before issuing the
// lease; unreadable state fails closed rather than assuming it is detached.
func juicefsVolumeHasPersistedRWAttachment(orgID, volumeID string) (bool, error) {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		state, err := readJuiceFSAttachmentState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			return false, err
		}
		if state.Meta.OrganizationID == orgID && state.Meta.VolumeID == volumeID && state.Meta.Mode == "rw" {
			return true, nil
		}
	}
	return false, nil
}

// juicefsQuotaRepairStrict is the only host path allowed to repair directory
// accounting.  It is invoked under a CP write-lock lease after every RW export
// has been quiesced.  It never repairs as part of a read/usage reconciliation.
func juicefsQuotaRepairStrict(c juicefsConfig, canonicalPath string, quotaBytes, inodeQuota int64) (juicefsQuotaObservation, int64, int64, error) {
	if canonicalPath == "" || !strings.HasPrefix(canonicalPath, "/") || strings.Contains(canonicalPath, "\x00") {
		return juicefsQuotaObservation{}, 0, 0, errors.New("invalid canonical JuiceFS quota path")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	if _, err := juicefsCommand(ctx, c, "quota", "check", c.MetaURL, "--path", canonicalPath, "--repair", "--strict"); err != nil {
		juicefsMetricCounters.quotaDrift.Add(1)
		return juicefsQuotaObservation{}, 0, 0, juicefsPostEffectUncertain("quota repair", err)
	}
	observation, err := verifyJuiceFSQuotaPath(c, canonicalPath, quotaBytes, inodeQuota)
	if err != nil {
		return juicefsQuotaObservation{}, 0, 0, juicefsPostEffectUncertain("quota repair readback", err)
	}
	row, err := juicefsSummaryRow(c, filepath.Join(c.MountRoot, strings.TrimPrefix(canonicalPath, "/")))
	if err != nil {
		return juicefsQuotaObservation{}, 0, 0, juicefsPostEffectUncertain("quota repair strict summary", err)
	}
	// Same convention as juicefsUsage: subtract the directory summary always
	// attributes to the target itself, so a repaired volume's reported
	// logical usage (juicefsQuotaRepairResult) agrees with juicefsUsage's.
	bytes, inodes, err := juicefsSummaryLogicalUsage(row)
	if err != nil {
		return juicefsQuotaObservation{}, 0, 0, juicefsPostEffectUncertain("quota repair strict summary", err)
	}
	if bytes > quotaBytes || inodes > inodeQuota || observation.UsedBytes > quotaBytes || observation.UsedInodes > inodeQuota {
		juicefsMetricCounters.quotaDrift.Add(1)
		return juicefsQuotaObservation{}, 0, 0, errors.New("JuiceFS repaired quota still exceeds its hard limit")
	}
	return observation, bytes, inodes, nil
}

func repairJuiceFSVolumeQuota(p juicefsQuotaRepairRequest) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil || !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS quota repair host is not healthy")
	}
	// The leaf lock intentionally spans strict repair.  It has no root/command
	// ancestor, so a concurrent incident cannot recreate or retire this same
	// volume's state while the durable receipt is being produced.
	unlock := juicefsQuotaRecoveryLeafLock(p.VolumeID)
	defer unlock()
	state, err := juicefsReadQuotaRecoveryState(p.VolumeID)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, errors.New("JuiceFS quota repair is not required for this volume")
		}
		return nil, errors.New("JuiceFS quota repair state is unreadable")
	}
	if !juicefsQuotaRepairIdentityMatches(state, p) || (state.State != "required" && state.State != "repairing" && state.State != "ready") {
		return nil, errors.New("JuiceFS quota repair state conflicts with the CP write lock")
	}
	if state.State == "ready" {
		if state.OperationID != p.OperationID || state.QuotaRepairLeaseID != p.QuotaRepairLeaseID || state.QuotaBytes != p.QuotaBytes || state.InodeQuota != p.InodeQuota {
			return nil, errors.New("JuiceFS quota repair replay conflicts with durable evidence")
		}
		return juicefsQuotaRepairResult(p, state, false), nil
	}
	if active, err := juicefsVolumeHasPersistedRWAttachment(p.OrganizationID, p.VolumeID); err != nil {
		return nil, errors.New("JuiceFS quota repair cannot prove local RW quiescence")
	} else if active {
		return nil, errors.New("JuiceFS quota repair requires every local RW attachment to be quiesced")
	}
	state.OperationID, state.QuotaRepairLeaseID = p.OperationID, p.QuotaRepairLeaseID
	state.State, state.UpdatedAt = "repairing", time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(p.VolumeID), state); err != nil {
		return nil, err
	}
	_, logicalBytes, logicalInodes, err := juicefsQuotaRepairStrict(c, juicefsInternalPath(p.OrganizationID, p.VolumeID), p.QuotaBytes, p.InodeQuota)
	if err != nil {
		return nil, err
	}
	state.LogicalBytes, state.LogicalInodes = logicalBytes, logicalInodes
	state.State, state.UpdatedAt = "ready", time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(p.VolumeID), state); err != nil {
		return nil, juicefsPostEffectUncertain("quota repair durable evidence", err)
	}
	return juicefsQuotaRepairResult(p, state, false), nil
}

// acknowledgeJuiceFSVolumeQuota is the second half of recovery. It does not
// perform filesystem I/O: it records that CP has durably consumed the exact
// strict-repair receipt while retaining all root-generation and incident
// identity. This prevents a healthy local remount from clearing a global
// writer fence before the CP has quiesced every compatible host.
func acknowledgeJuiceFSVolumeQuota(p juicefsQuotaRepairRequest) (map[string]any, error) {
	if err := p.validatedAck(); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil || validateJuiceFSNamespace(c, p.NamespaceFingerprint) != nil || !juicefsRuntimeHealthyUnfenced(c) {
		return nil, errors.New("JuiceFS quota repair acknowledgement host is not healthy")
	}
	unlock := juicefsQuotaRecoveryLeafLock(p.VolumeID)
	state, err := juicefsReadQuotaRecoveryState(p.VolumeID)
	if err != nil {
		unlock()
		return nil, errors.New("JuiceFS quota repair acknowledgement state is unavailable")
	}
	if !juicefsQuotaRepairIdentityMatches(state, p) || (state.State != "ready" && state.State != "acknowledged") ||
		state.OperationID != p.RepairOperationID || state.QuotaRepairLeaseID != p.QuotaRepairLeaseID {
		unlock()
		return nil, errors.New("JuiceFS quota repair acknowledgement conflicts with durable repair evidence")
	}
	if state.AckOperationID != "" && state.AckOperationID != p.OperationID {
		unlock()
		return nil, errors.New("JuiceFS quota repair acknowledgement conflicts with durable stage identity")
	}
	// Require the original repair-stage receipt rather than inferring success
	// from ordinary quota state. The receipt includes the same opaque
	// incident/lease identity and strict logical readback result.
	repairReceipt, err := juicefsReadOperationReceipt(p.RepairOperationID)
	if err != nil || repairReceipt.CommandOp != "volume.juicefs_quota_repair" ||
		repairReceipt.VolumeID != p.VolumeID || repairReceipt.OrganizationID != p.OrganizationID ||
		repairReceipt.VolumeGeneration != p.VolumeGeneration || repairReceipt.NamespaceFingerprint != p.NamespaceFingerprint ||
		repairReceipt.ProjectQuotaBytes != p.QuotaBytes || repairReceipt.ProjectInodeQuota != p.InodeQuota ||
		repairReceipt.QuotaRepairLeaseID != p.QuotaRepairLeaseID || repairReceipt.QuotaRepairIncidentID != p.QuotaRepairIncidentID {
		unlock()
		return nil, errors.New("JuiceFS quota repair acknowledgement cannot prove the repair receipt")
	}
	if state.State == "acknowledged" {
		if state.AckOperationID != p.OperationID {
			unlock()
			return nil, errors.New("JuiceFS quota repair acknowledgement replay conflicts with durable state")
		}
		result := juicefsQuotaRepairResult(p, state, true)
		unlock()
		return result, nil
	}
	state.AckOperationID, state.State, state.UpdatedAt = p.OperationID, "acknowledged", time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(p.VolumeID), state); err != nil {
		unlock()
		return nil, juicefsPostEffectUncertain("quota repair acknowledgement durable evidence", err)
	}
	result := juicefsQuotaRepairResult(p, state, true)
	unlock() // MaybeUnfence may take the root state lock; never invert it.
	juicefsMaybeUnfenceAfterQuotaRepair(c)
	return result, nil
}

func juicefsQuotaRepairResult(p juicefsQuotaRepairRequest, state juicefsQuotaRecoveryState, acknowledged bool) map[string]any {
	result := map[string]any{
		"volumeId": p.VolumeID, "organizationId": p.OrganizationID, "volumeGeneration": p.VolumeGeneration,
		"quotaBytes": p.QuotaBytes, "inodeQuota": p.InodeQuota, "logicalBytes": state.LogicalBytes,
		"logicalInodes": state.LogicalInodes, "repaired": true,
		// These opaque recovery fence values are validated only by CP's private
		// lifecycle worker/status receipt. They are not a public API payload.
		"quotaRepairIncidentId": state.QuotaRepairIncidentID, "quotaRepairLeaseId": state.QuotaRepairLeaseID,
		"agentGeneration": state.AgentGeneration, "previousRootGeneration": juicefsPublicRootGeneration(state.PreviousRootGeneration),
		"rootGeneration": juicefsPublicRootGeneration(state.RootGeneration),
	}
	if acknowledged {
		result["acknowledged"] = true
	}
	return result
}

func juicefsParseQuotaSize(value string) (int64, error) {
	fields := strings.Fields(strings.TrimSpace(value))
	if len(fields) != 2 {
		return 0, errors.New("invalid JuiceFS quota capacity")
	}
	n, err := strconv.ParseFloat(strings.ReplaceAll(fields[0], ",", ""), 64)
	if err != nil || n < 0 {
		return 0, errors.New("invalid JuiceFS quota capacity")
	}
	mult := float64(1)
	switch fields[1] {
	case "B":
		mult = 1
	case "KiB":
		mult = 1 << 10
	case "MiB":
		mult = 1 << 20
	case "GiB":
		mult = 1 << 30
	case "TiB":
		mult = 1 << 40
	case "PiB":
		mult = 1 << 50
	default:
		return 0, errors.New("unknown JuiceFS quota capacity unit")
	}
	return int64(n * mult), nil
}

// quota get is the enforcement authority. summary is retained for logical
// usage presentation, but must never be mistaken for proof that the hard
// directory quota was actually committed to JuiceFS metadata.
func juicefsQuotaObservationFor(c juicefsConfig, orgID, volumeID string) (juicefsQuotaObservation, error) {
	return juicefsQuotaObservationForPath(c, juicefsInternalPath(orgID, volumeID))
}

// juicefsQuotaCheckPath is intentionally a read/reconciliation fence, never
// an implicit repair. JuiceFS directory-quota accounting can be stale after an
// abnormal client exit; accepting `quota get`/`summary` alone would turn that
// uncertainty into an apparently healthy usage sample. A repair is an
// explicit operator/reconciler operation with its own durable audit instead.
func juicefsQuotaCheckPath(c juicefsConfig, canonicalPath string) error {
	if canonicalPath == "" || !strings.HasPrefix(canonicalPath, "/") || strings.Contains(canonicalPath, "\x00") {
		return errors.New("invalid canonical JuiceFS quota path")
	}
	for _, part := range strings.Split(canonicalPath, "/") {
		if part == "." || part == ".." {
			return errors.New("invalid canonical JuiceFS quota path")
		}
	}
	// Clients flush directory-quota usage deltas asynchronously, so a check
	// taken while writes are in flight (or just after one) reports a transient
	// quota != summary mismatch that clears within seconds. Only a mismatch
	// that survives a few spaced re-checks counts as uncertain accounting.
	for attempt := 0; ; attempt++ {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		_, err := juicefsCommand(ctx, c, "quota", "check", c.MetaURL, "--path", canonicalPath)
		cancel()
		if err == nil {
			return nil
		}
		if attempt >= len(juicefsQuotaCheckRetryDelays) {
			juicefsMetricCounters.quotaDrift.Add(1)
			return errors.New("JuiceFS quota accounting check is uncertain")
		}
		time.Sleep(juicefsQuotaCheckRetryDelays[attempt])
	}
}

var juicefsQuotaCheckRetryDelays = []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}

// juicefsQuotaObservationForPath is deliberately private. Its only callers
// pass stable-ID-derived canonical paths (tenant volume or hidden system Git
// project); no API/guest payload can choose a JuiceFS quota lookup path.
func juicefsQuotaObservationForPath(c juicefsConfig, canonicalPath string) (juicefsQuotaObservation, error) {
	if canonicalPath == "" || !strings.HasPrefix(canonicalPath, "/") || strings.Contains(canonicalPath, "\x00") {
		return juicefsQuotaObservation{}, errors.New("invalid canonical JuiceFS quota path")
	}
	for _, part := range strings.Split(canonicalPath, "/") {
		if part == "." || part == ".." {
			return juicefsQuotaObservation{}, errors.New("invalid canonical JuiceFS quota path")
		}
	}
	if err := juicefsQuotaCheckPath(c, canonicalPath); err != nil {
		return juicefsQuotaObservation{}, err
	}
	return juicefsQuotaGetPath(c, canonicalPath)
}

// juicefsQuotaGetPath reads a quota's limits and recorded usage without the
// accounting check. Only a caller that does not trust the usage (a delete
// about to remove the quota) may use it alone.
func juicefsQuotaGetPath(c juicefsConfig, canonicalPath string) (juicefsQuotaObservation, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	out, err := juicefsCommand(ctx, c, "quota", "get", c.MetaURL, "--path", canonicalPath)
	if err != nil {
		return juicefsQuotaObservation{}, err
	}
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "|") || strings.Contains(line, "Path") || strings.Contains(line, "---") {
			continue
		}
		parts := strings.Split(line, "|")
		if len(parts) < 9 {
			continue
		}
		columns := make([]string, 0, len(parts)-2)
		for _, part := range parts[1 : len(parts)-1] {
			columns = append(columns, strings.TrimSpace(part))
		}
		if len(columns) < 7 || columns[0] != canonicalPath {
			continue
		}
		quota, err := juicefsParseQuotaSize(columns[1])
		if err != nil {
			return juicefsQuotaObservation{}, err
		}
		used, err := juicefsParseQuotaSize(columns[2])
		if err != nil {
			return juicefsQuotaObservation{}, err
		}
		inodeQuota, err := strconv.ParseInt(strings.ReplaceAll(columns[4], ",", ""), 10, 64)
		if err != nil {
			return juicefsQuotaObservation{}, errors.New("invalid JuiceFS inode quota")
		}
		usedInodes, err := strconv.ParseInt(strings.ReplaceAll(columns[5], ",", ""), 10, 64)
		if err != nil {
			return juicefsQuotaObservation{}, errors.New("invalid JuiceFS quota inode usage")
		}
		return juicefsQuotaObservation{QuotaBytes: quota, InodeQuota: inodeQuota, UsedBytes: used, UsedInodes: usedInodes}, nil
	}
	return juicefsQuotaObservation{}, errors.New("JuiceFS quota readback did not contain the authorized volume")
}

func verifyJuiceFSQuota(c juicefsConfig, orgID, volumeID string, quotaBytes, inodeQuota int64) (juicefsQuotaObservation, error) {
	return verifyJuiceFSQuotaPath(c, juicefsInternalPath(orgID, volumeID), quotaBytes, inodeQuota)
}

// verifyJuiceFSQuotaLimits compares only the hard limits with the CP's
// evidence. It is what attach/hydrate needs: whether the usage counters have
// caught up with in-flight writes says nothing about which limits are set, and
// gating on it made a volume that another sandbox was writing unmountable.
func verifyJuiceFSQuotaLimits(c juicefsConfig, orgID, volumeID string, quotaBytes, inodeQuota int64) error {
	juicefsMetricCounters.quotaReconciliations.Add(1)
	observation, err := juicefsQuotaGetPath(c, juicefsInternalPath(orgID, volumeID))
	if err != nil {
		return err
	}
	if observation.QuotaBytes != quotaBytes || observation.InodeQuota != inodeQuota {
		juicefsMetricCounters.quotaDrift.Add(1)
		return errors.New("JuiceFS quota readback does not match requested hard limits")
	}
	return nil
}

func verifyJuiceFSQuotaPath(c juicefsConfig, canonicalPath string, quotaBytes, inodeQuota int64) (juicefsQuotaObservation, error) {
	juicefsMetricCounters.quotaReconciliations.Add(1)
	observation, err := juicefsQuotaObservationForPath(c, canonicalPath)
	if err != nil {
		return juicefsQuotaObservation{}, err
	}
	if observation.QuotaBytes != quotaBytes || observation.InodeQuota != inodeQuota {
		juicefsMetricCounters.quotaDrift.Add(1)
		return juicefsQuotaObservation{}, errors.New("JuiceFS quota readback does not match requested hard limits")
	}
	return observation, nil
}

// hydrateJuiceFSVolumeCache treats the local JSON as evidence/cache only. The
// shared JuiceFS directory and its quota readback are authoritative, which is
// what lets usage/delete/reconciliation run on a compatible host that did not
// execute the original create command.
func hydrateJuiceFSVolumeCache(c juicefsConfig, orgID, volumeID, fingerprint string) (juicefsVolumeMeta, error) {
	if err := validateJuiceFSIDs(map[string]string{"organization_id": orgID, "volume_id": volumeID}); err != nil {
		return juicefsVolumeMeta{}, err
	}
	if err := validateJuiceFSNamespace(c, fingerprint); err != nil {
		return juicefsVolumeMeta{}, err
	}
	export, err := openJuiceFSConfinedExport(c, juicefsAttachmentMeta{OrganizationID: orgID, VolumeID: volumeID})
	if err != nil {
		return juicefsVolumeMeta{}, errors.New("JuiceFS canonical volume directory is unavailable")
	}
	export.Close()
	observation, err := juicefsQuotaObservationFor(c, orgID, volumeID)
	if err != nil {
		return juicefsVolumeMeta{}, err
	}
	if observation.QuotaBytes < 1<<30 || observation.InodeQuota < 1 {
		return juicefsVolumeMeta{}, errors.New("JuiceFS canonical volume has no hard quota")
	}
	m := juicefsVolumeMeta{VolumeID: volumeID, OrganizationID: orgID, NamespaceFingerprint: fingerprint, QuotaBytes: observation.QuotaBytes, InodeQuota: observation.InodeQuota, OperationID: "cache:canonical-readback"}
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsVolumeStateRoot, volumeID), m); err != nil {
		return juicefsVolumeMeta{}, err
	}
	return m, nil
}

// hydrateJuiceFSVolumeForRequest deliberately ignores any old per-host cache
// fields. A host that never saw create must be able to attach, reconcile,
// checkpoint and delete only after the canonical directory and exact quota
// readback agree with the CP's safe request evidence.
func hydrateJuiceFSVolumeForRequest(c juicefsConfig, p juicefsVolumeRequest, requireGeneration bool) (juicefsVolumeMeta, error) {
	return hydrateJuiceFSVolumeForRequestWithRootRecovery(c, p, requireGeneration, false)
}

func hydrateJuiceFSVolumeForRequestWithRootRecovery(c juicefsConfig, p juicefsVolumeRequest, requireGeneration, allowRootRecovery bool) (juicefsVolumeMeta, error) {
	if err := p.validated(requireGeneration); err != nil {
		return juicefsVolumeMeta{}, err
	}
	if allowRootRecovery {
		if err := validateJuiceFSNamespace(c, p.NamespaceFingerprint); err != nil || !juicefsRuntimeHealthyUnfenced(c) {
			return juicefsVolumeMeta{}, errors.New("JuiceFS root mount is not healthy for transport recovery")
		}
	} else if err := juicefsReady(c, p.NamespaceFingerprint); err != nil {
		return juicefsVolumeMeta{}, err
	}
	export, err := openJuiceFSConfinedExport(c, juicefsAttachmentMeta{OrganizationID: p.OrganizationID, VolumeID: p.VolumeID})
	if err != nil {
		return juicefsVolumeMeta{}, errors.New("JuiceFS canonical volume directory is unavailable")
	}
	export.Close()
	if err := verifyJuiceFSQuotaLimits(c, p.OrganizationID, p.VolumeID, p.QuotaBytes, p.InodeQuota); err != nil {
		return juicefsVolumeMeta{}, errors.New("JuiceFS canonical volume quota differs from CP evidence")
	}
	m := juicefsVolumeMeta{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota, OperationID: "cache:" + p.VolumeGeneration}
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsVolumeStateRoot, p.VolumeID), m); err != nil {
		return juicefsVolumeMeta{}, err
	}
	return m, nil
}

func createJuiceFSVolume(volumeID, orgID string, quotaBytes, inodeQuota int64, fingerprint, operationID string) (juicefsVolumeMeta, error) {
	if err := validateJuiceFSIDs(map[string]string{"volume_id": volumeID, "organization_id": orgID, "operation_id": operationID}); err != nil {
		return juicefsVolumeMeta{}, err
	}
	if quotaBytes < 1<<30 || quotaBytes%(1<<30) != 0 || inodeQuota < 1 {
		return juicefsVolumeMeta{}, errors.New("JuiceFS quota must be whole GiB and inode quota positive")
	}
	if err := juicefsCreateAdmissionNotCancelled(operationID); err != nil {
		return juicefsVolumeMeta{}, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return juicefsVolumeMeta{}, err
	}
	if err = juicefsReady(c, fingerprint); err != nil {
		return juicefsVolumeMeta{}, err
	}
	path := juicefsStatePath(juicefsVolumeStateRoot, volumeID)
	var old juicefsVolumeMeta
	if err := readJuiceFSJSON(path, &old); err == nil {
		if old.VolumeID == volumeID && old.OrganizationID == orgID && old.QuotaBytes == quotaBytes && old.InodeQuota == inodeQuota && old.NamespaceFingerprint == fingerprint {
			return old, nil
		}
		return juicefsVolumeMeta{}, errors.New("JuiceFS volume create conflicts with durable host state")
	} else if !os.IsNotExist(err) {
		return juicefsVolumeMeta{}, err
	}
	live := juicefsLiveDir(c, orgID, volumeID)
	if err := os.MkdirAll(live, 0o700); err != nil {
		return juicefsVolumeMeta{}, fmt.Errorf("create JuiceFS volume directory: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	if _, err := juicefsCommand(ctx, c, "quota", "set", c.MetaURL, "--path", juicefsInternalPath(orgID, volumeID), "--capacity", strconv.FormatInt(quotaBytes>>30, 10), "--inodes", strconv.FormatInt(inodeQuota, 10)); err != nil {
		return juicefsVolumeMeta{}, juicefsPostEffectUncertain("volume quota apply", err)
	}
	if _, err := verifyJuiceFSQuota(c, orgID, volumeID, quotaBytes, inodeQuota); err != nil {
		return juicefsVolumeMeta{}, juicefsPostEffectUncertain("volume quota readback", err)
	}
	// Before the durable record, so a replay that finds the record knows the
	// wait already happened.
	time.Sleep(juicefsQuotaPropagationWait)
	m := juicefsVolumeMeta{volumeID, orgID, fingerprint, quotaBytes, inodeQuota, operationID}
	if err := writeJuiceFSJSON(path, m); err != nil {
		return juicefsVolumeMeta{}, juicefsPostEffectUncertain("volume quota durable evidence", err)
	}
	return m, nil
}

func resizeJuiceFSVolume(p juicefsResizeRequest) (juicefsVolumeMeta, error) {
	if err := p.validated(); err != nil {
		return juicefsVolumeMeta{}, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return juicefsVolumeMeta{}, err
	}
	if err = juicefsReady(c, p.NamespaceFingerprint); err != nil {
		return juicefsVolumeMeta{}, err
	}
	// Do not trust `volumes/<id>.json`: it is an optimization/evidence cache
	// and does not exist on a host that did not run create. The shared live
	// directory plus exact old quota is the authoritative resize fence.
	currentEvidence := p.juicefsVolumeRequest
	currentEvidence.QuotaBytes, currentEvidence.InodeQuota = p.CurrentQuotaBytes, p.CurrentInodeQuota
	current, err := hydrateJuiceFSVolumeForRequest(c, currentEvidence, true)
	if err != nil {
		return juicefsVolumeMeta{}, errors.New("JuiceFS resize precondition differs from canonical live quota")
	}
	if current.QuotaBytes == p.QuotaBytes && current.InodeQuota == p.InodeQuota {
		current.OperationID = p.OperationID
		if err := writeJuiceFSJSON(juicefsStatePath(juicefsVolumeStateRoot, p.VolumeID), current); err != nil {
			return juicefsVolumeMeta{}, err
		}
		return current, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	if _, err := juicefsCommand(ctx, c, "quota", "set", c.MetaURL, "--path", juicefsInternalPath(p.OrganizationID, p.VolumeID), "--capacity", strconv.FormatInt(p.QuotaBytes>>30, 10), "--inodes", strconv.FormatInt(p.InodeQuota, 10)); err != nil {
		return juicefsVolumeMeta{}, juicefsPostEffectUncertain("volume quota apply", err)
	}
	if _, err := verifyJuiceFSQuota(c, p.OrganizationID, p.VolumeID, p.QuotaBytes, p.InodeQuota); err != nil {
		return juicefsVolumeMeta{}, juicefsPostEffectUncertain("volume quota readback", err)
	}
	current.QuotaBytes, current.InodeQuota, current.OperationID = p.QuotaBytes, p.InodeQuota, p.OperationID
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsVolumeStateRoot, p.VolumeID), current); err != nil {
		return juicefsVolumeMeta{}, juicefsPostEffectUncertain("volume quota durable evidence", err)
	}
	// A local attachment record is recovery evidence rather than the immutable
	// export identity. Refresh its cached quota after canonical readback so a
	// later root-client-loss fence does not publish stale pre-resize limits.
	if err := juicefsRefreshPersistedAttachmentQuota(p.OrganizationID, p.VolumeID, p.QuotaBytes, p.InodeQuota); err != nil {
		return juicefsVolumeMeta{}, juicefsPostEffectUncertain("volume quota attachment recovery evidence", err)
	}
	return current, nil
}

func juicefsRefreshPersistedAttachmentQuota(orgID, volumeID string, quotaBytes, inodeQuota int64) error {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		state, err := readJuiceFSAttachmentState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil {
			return err
		}
		if state.Meta.OrganizationID != orgID || state.Meta.VolumeID != volumeID {
			continue
		}
		state.Meta.QuotaBytes, state.Meta.InodeQuota, state.UpdatedAt = quotaBytes, inodeQuota, time.Now().UTC()
		if err := writeJuiceFSJSON(juicefsAttachmentStatePath(state.Meta.AttachmentID), state); err != nil {
			return err
		}
	}
	return nil
}

func attachJuiceFSVolume(meta juicefsAttachmentMeta) (*juicefsVolumeMount, error) {
	return attachJuiceFSVolumeWithRootRecovery(meta, false)
}

func attachJuiceFSVolumeWithRootRecovery(meta juicefsAttachmentMeta, allowRootRecovery bool) (*juicefsVolumeMount, error) {
	leaveAdmission, err := juicefsClosureAdmissionBegin()
	if err != nil {
		return nil, err
	}
	defer leaveAdmission()
	if err := validateJuiceFSIDs(map[string]string{"attachment_id": meta.AttachmentID, "volume_id": meta.VolumeID, "organization_id": meta.OrganizationID, "sandbox_id": meta.SandboxID, "operation_id": meta.OperationID}); err != nil {
		return nil, err
	}
	if err := validateSharedMountPath(meta.MountPath); err != nil {
		return nil, err
	}
	if err := validateSharedSubpath(meta.Subpath); err != nil {
		return nil, err
	}
	if meta.Mode != "ro" && meta.Mode != "rw" {
		return nil, errors.New("mode must be ro or rw")
	}
	if err := validateJuiceFSGitWorkspaceAttachment(meta); err != nil {
		return nil, err
	}
	if meta.AttachEpoch < 1 || meta.AttachEpoch > int64(juicefsMetricsMaxCounter) {
		return nil, errors.New("JuiceFS attach epoch is required and must be a safe positive integer")
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return nil, err
	}
	if allowRootRecovery {
		if err = validateJuiceFSNamespace(c, meta.NamespaceFingerprint); err != nil || !juicefsRuntimeHealthyUnfenced(c) {
			return nil, errors.New("JuiceFS root mount is not healthy for transport recovery")
		}
	} else if err = juicefsReady(c, meta.NamespaceFingerprint); err != nil {
		return nil, err
	}
	if err := juicefsRWAttachQuotaRepairClear(meta); err != nil {
		return nil, err
	}
	rootMountGeneration, err := juicefsMountGenerationProbe(c)
	if err != nil {
		return nil, errors.New("JuiceFS root mount generation is unavailable for attachment")
	}
	unlock := juicefsAttachmentLock(meta.AttachmentID)
	defer unlock()
	if v, ok := juicefsVolumes.Load(meta.AttachmentID); ok {
		m := v.(*juicefsVolumeMount)
		if !juicefsAttachmentIdentityMatches(m.meta, meta) {
			return nil, errors.New("JuiceFS attachment replay conflicts with active attachment identity")
		}
		// A supervisor leaves the map entry in place while recording
		// recovering/replay_required. Re-open the durable record and prove every
		// transport endpoint before a same-operation replay can report success.
		state, stateErr := readJuiceFSAttachmentState(meta.AttachmentID)
		if stateErr != nil || !juicefsAttachmentIdentityMatches(state.Meta, meta) || state.RecoveryState != "active" || juicefsProvePersistedAttachmentTransport(state, meta.Mode == "ro", "active") != nil {
			return nil, juicefsPostEffectUncertain("attachment replay readback", errors.New("JuiceFS in-memory attachment transport is not positively active"))
		}
		return m, nil
	}
	durableIdentity := false
	if state, err := readJuiceFSAttachmentState(meta.AttachmentID); err == nil {
		// Never let an old desired-state record be silently overwritten by a
		// different CP attach/generation. The CP must first reconcile/detach the
		// exact stale transport; replacing its JSON would risk reviving RW I/O.
		if !juicefsAttachmentIdentityMatches(state.Meta, meta) {
			return nil, errors.New("JuiceFS attachment replay conflicts with durable attachment identity")
		}
		durableIdentity = true
	} else if !os.IsNotExist(err) {
		return nil, errors.New("JuiceFS durable attachment state is unreadable")
	}
	// A fresh attachment must match current CP quota evidence exactly.
	// Replaying/recovering an already-authorized attachment instead proves the
	// canonical directory still has a hard quota and refreshes local cache.
	// Its pre-resize quota is not export identity and cannot strand resize.
	if durableIdentity {
		if _, err = hydrateJuiceFSVolumeCache(c, meta.OrganizationID, meta.VolumeID, meta.NamespaceFingerprint); err != nil {
			return nil, errors.New("JuiceFS canonical volume quota cannot be re-read for attachment replay")
		}
	} else if _, err = hydrateJuiceFSVolumeForRequestWithRootRecovery(c, juicefsVolumeRequest{
		VolumeID: meta.VolumeID, OrganizationID: meta.OrganizationID, NamespaceFingerprint: meta.NamespaceFingerprint,
		QuotaBytes: meta.QuotaBytes, InodeQuota: meta.InodeQuota, VolumeGeneration: meta.VolumeGeneration, OperationID: meta.OperationID,
	}, true, allowRootRecovery); err != nil {
		return nil, err
	}
	vmsMu.Lock()
	vm := vms[meta.SandboxID]
	if vm == nil || vm.apiSock == "" {
		vmsMu.Unlock()
		return nil, errors.New("sandbox is not running on this host")
	}
	epoch, apiSock, jail, cpu, ram := vm.epoch, vm.apiSock, vm.jailDir, vm.cpu, vm.ramMb
	vmsMu.Unlock()
	if !waitForGuestReady(meta.SandboxID, 10*time.Second) {
		return nil, errors.New("sandbox guest is not ready for JuiceFS attach")
	}
	if occupied, err := guestVolumeMountPathCollision(meta.SandboxID, meta.MountPath); err != nil || occupied != "" {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("mount path overlaps an existing managed volume")
	}
	// Publish the cross-host writer fence before anything can write. Every
	// local attachment record is invisible to a sibling host, so this shared
	// filesystem marker is the only thing standing between a live RW writer
	// here and a volume delete dispatched to another host.
	if err := juicefsWriteRWAttachmentMarker(c, hostID, meta); err != nil {
		return nil, err
	}
	removeAttachmentFence := func() error {
		return juicefsRemoveRWAttachmentMarker(c, meta.OrganizationID, meta.VolumeID, meta.AttachmentID)
	}
	// A Git worktree's subpath is created here, under the same cross-host write
	// fence as the export itself, because no earlier operation can have made it:
	// the workspace bootstrap deliberately waits for a proven guest export. The
	// directory is derived entirely from CP-fenced identity and made with the
	// same confined openat2 walk the bootstrap uses, so this is the ordering fix
	// and not a relaxation of the subpath boundary.
	if meta.GitWorkspaceID != "" {
		if !juicefsGitRuntimeHealthy(c) {
			return nil, errors.Join(errors.New("Development JuiceFS Git capability is unavailable"), removeAttachmentFence())
		}
		workspace, wErr := ensureJuiceFSGitWorkspace(c, meta.OrganizationID, meta.VolumeID, meta.GitWorkspaceID)
		if wErr != nil {
			return nil, errors.Join(wErr, removeAttachmentFence())
		}
		workspace.Close()
	}
	source, err := openJuiceFSConfinedExport(c, meta)
	if err != nil {
		return nil, errors.Join(err, removeAttachmentFence())
	}
	defer source.Close()
	base := filepath.Join(juicefsAttachmentRoot, meta.AttachmentID)
	export := filepath.Join(base, "export")
	socket := filepath.Join(jail, "juicefs-"+sharedVolumeTag(meta.AttachmentID)+".sock")
	if err := os.MkdirAll(export, 0o700); err != nil {
		return nil, errors.Join(err, removeAttachmentFence())
	}
	if err := bindJuiceFSConfinedExport(source, export, meta.Mode == "ro"); err != nil {
		return nil, errors.Join(err, juicefsRemoveAttachmentBase(base, export), removeAttachmentFence())
	}
	rollbackExport := func() error {
		if err := juicefsRemoveAttachmentBase(base, export); err != nil {
			return err
		}
		return removeAttachmentFence()
	}
	m := &juicefsVolumeMount{meta: meta, export: export, socket: socket, epoch: epoch, generation: uint64(time.Now().UnixNano()), rootMountGeneration: rootMountGeneration, done: make(chan struct{})}
	if err := writeJuiceFSAttachmentState(m, "attaching", ""); err != nil {
		if rollbackErr := rollbackExport(); rollbackErr != nil {
			return nil, juicefsPostEffectUncertain("attachment bind rollback", errors.Join(err, rollbackErr))
		}
		return nil, err
	}
	if err := startJuiceFSVirtiofsd(m, cpu, ram); err != nil {
		cleanupErr := juicefsRollbackAttachment(m, apiSock, false, false)
		if cleanupErr != nil {
			juicefsMarkRecovery(m, "replay_required", cleanupErr)
			return nil, juicefsPostEffectUncertain("attachment transport rollback", errors.Join(err, cleanupErr))
		}
		return nil, juicefsPostEffectUncertain("attachment transport initialization", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, e := os.Stat(socket); e == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, e := os.Stat(socket); e != nil {
		cleanupErr := juicefsRollbackAttachment(m, apiSock, false, false)
		if cleanupErr != nil {
			juicefsMarkRecovery(m, "replay_required", cleanupErr)
			return nil, juicefsPostEffectUncertain("attachment transport rollback", cleanupErr)
		}
		return nil, juicefsPostEffectUncertain("attachment transport initialization", errors.New("JuiceFS virtiofsd socket did not become ready"))
	}
	deviceID, ghostRepair, deviceErr := juicefsPublishDeviceIdentity(apiSock, meta.AttachmentID)
	if deviceErr != nil {
		cleanupErr := juicefsRollbackAttachment(m, apiSock, false, false)
		if cleanupErr != nil {
			juicefsMarkRecovery(m, "replay_required", cleanupErr)
			return nil, juicefsPostEffectUncertain("attachment transport rollback", cleanupErr)
		}
		if errors.Is(deviceErr, errJuiceFSTransportPoisoned) {
			return nil, juicefsFailClosedOnPoisonedTransport(m, deviceErr)
		}
		return nil, juicefsPostEffectUncertain("attachment device identity", deviceErr)
	}
	if _, err := chRemoteCtx(apiSock, 15*time.Second, "add-fs", fmt.Sprintf("id=%s,tag=%s,socket=%s,num_queues=1,queue_size=1024", deviceID, sharedVolumeTag(meta.AttachmentID), socket)); err != nil {
		cleanupErr := juicefsRollbackAttachment(m, apiSock, false, true)
		if cleanupErr != nil {
			juicefsMarkRecovery(m, "replay_required", cleanupErr)
			return nil, juicefsPostEffectUncertain("attachment device rollback", cleanupErr)
		}
		return nil, juicefsPostEffectUncertain("attachment device publication", errors.New("JuiceFS add-fs failed"))
	}
	// The device is plugged at the slot the guest's dead instance still holds,
	// so the guest has not looked at it and mounting the tag now would resolve
	// to the corpse. Make it re-probe, or refuse -- never mount on hope.
	if ghostRepair {
		verdict, repairErr := juicefsRepairGuestVirtiofsBinding(meta.SandboxID, sharedVolumeTag(meta.AttachmentID))
		if repairErr != nil {
			// guestMayExist is false on purpose: nothing has been mounted by
			// this attempt, and asking a guest that may hold a dead instance to
			// unmount is the operation that wedges it for good.
			cleanupErr := juicefsRollbackAttachment(m, apiSock, false, true)
			if cleanupErr != nil {
				juicefsMarkRecovery(m, "replay_required", cleanupErr)
				return nil, juicefsPostEffectUncertain("attachment guest rebind rollback", errors.Join(repairErr, cleanupErr))
			}
			return nil, juicefsFailClosedOnPoisonedTransport(m, repairErr)
		}
		log.Printf("[host-agent] JuiceFS attachment %s: guest virtio-fs binding for %s is %s after the re-probe", meta.AttachmentID, sharedVolumeTag(meta.AttachmentID), verdict)
	}
	// A FIRST PUBLICATION CANNOT MEET A GHOST, SO IT MUST NOT BE ABLE TO DIAGNOSE
	// ONE. durableIdentity means this host already holds an attachment record for
	// this id, i.e. this tag has been published into a guest before; ghostRepair
	// means one demonstrably was. Without either, there is no prior virtio-fs
	// instance in this guest for the tag, so an unanswering mount is a mount that
	// has not started answering, never a dead binding.
	if err := mountSharedVolumeInGuest(meta.SandboxID, meta.MountPath, sharedVolumeTag(meta.AttachmentID), meta.Mode, durableIdentity || ghostRepair); err != nil {
		// Never ask the guest to unmount a mount that has not answered: the
		// teardown of one that never will drains its queues under the driver's
		// global mutex and does not return. That rule is the same for both
		// verdicts; what they mean is not.
		guestMayExist := !errors.Is(err, errSharedVolumeGuestMountUnresponsive) && !errors.Is(err, errSharedVolumeGuestMountSilent)
		cleanupErr := juicefsRollbackAttachment(m, apiSock, guestMayExist, true)
		if cleanupErr != nil {
			juicefsMarkRecovery(m, "replay_required", cleanupErr)
			return nil, juicefsPostEffectUncertain("attachment guest rollback", errors.Join(err, cleanupErr))
		}
		if errors.Is(err, errSharedVolumeGuestMountUnresponsive) {
			return nil, juicefsFailClosedOnPoisonedTransport(m, fmt.Errorf("%w: %v", errJuiceFSTransportPoisoned, err))
		}
		return nil, juicefsPostEffectUncertain("attachment guest publication", err)
	}
	juicefsVolumes.Store(meta.AttachmentID, m)
	if err := writeJuiceFSAttachmentState(m, "active", ""); err != nil {
		// Do not return an attach failure while an untracked RW guest mount is
		// still live. The earlier "attaching" record is durable; either fully
		// roll the guest/device/export back or mark that record replay-required.
		cleanupErr := juicefsRollbackAttachment(m, apiSock, true, true)
		if cleanupErr != nil {
			juicefsMarkRecovery(m, "replay_required", cleanupErr)
			return nil, juicefsPostEffectUncertain("attachment publication rollback", errors.Join(err, cleanupErr))
		}
		juicefsVolumes.Delete(meta.AttachmentID)
		if removeErr := os.Remove(juicefsAttachmentStatePath(meta.AttachmentID)); removeErr != nil && !os.IsNotExist(removeErr) {
			// The guest/device/export are already absent. Preserve the exact
			// attaching identity so a status probe or same-operation replay can
			// prove/finish cleanup instead of reporting attached+failed.
			return nil, juicefsPostEffectUncertain("attachment rollback durable evidence", removeErr)
		}
		return nil, fmt.Errorf("persist JuiceFS attachment publication: %w", err)
	}
	go juicefsSuperviseVirtiofs(m, cpu, ram)
	return m, nil
}

// startJuiceFSVirtiofsd records a pre-spawn scope then the exact wrapper
// identity before add-fs can publish it.  The scope covers an agent crash in
// the small window before /proc identity is available; the tuple prevents PID
// reuse from killing an unrelated process during replay.
func startJuiceFSVirtiofsd(m *juicefsVolumeMount, cpu, ram int) error {
	leaveAdmission, err := juicefsClosureAdmissionBegin()
	if err != nil {
		return err
	}
	defer leaveAdmission()
	if m == nil || !sharedVolumeScopedRuntimeAvailable() {
		return errors.New("JuiceFS virtiofsd scoped runtime is unavailable")
	}
	if err := juicefsCheckpointAllowsTransportRecovery(m.meta.AttachmentID); err != nil {
		return err
	}
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return errors.New("JuiceFS attachment transport is stopping")
	}
	if previous := m.process; previous != nil {
		select {
		case <-previous.done:
		default:
			m.mu.Unlock()
			return errors.New("JuiceFS previous transport generation is still running")
		}
	}
	m.generation++
	m.scope = sharedVolumeProcessScope("jfs", m.meta.AttachmentID)
	m.process, m.cmd = nil, nil
	m.pid, m.start = 0, 0
	m.mu.Unlock()
	if err := writeJuiceFSAttachmentState(m, "starting_transport", ""); err != nil {
		return err
	}
	cmd := launchSharedVolumeVirtiofsdWithScope(m.meta.SandboxID, cpu, ram, m.socket, m.export, m.scope)
	if err := setSharedVolumeVirtiofsdCacheNever(cmd); err != nil {
		return err
	}
	cmd.Env = sharedVolumeProcessEnv()
	lg := openLogShared(filepath.Dir(m.export), "virtiofsd.log")
	cmd.Stdout, cmd.Stderr = lg, lg
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := startSharedVolumeLoggedCommand(cmd, lg); err != nil {
		return fmt.Errorf("JuiceFS virtiofsd start: %w", err)
	}
	// Own Wait before identity persistence, socket readiness, add-fs, or guest
	// mount can fail. Rollback must not depend on a supervisor that only starts
	// after successful publication, or wait on its own recovery goroutine.
	process := adoptJuiceFSVirtiofsProcess(m, cmd)
	if process.start == 0 {
		return errors.Join(errors.New("JuiceFS virtiofsd process identity is unavailable"), juicefsStopVirtiofsd(m))
	}
	if err := writeJuiceFSAttachmentState(m, "transport_ready", ""); err != nil {
		if stopErr := juicefsStopVirtiofsd(m); stopErr != nil {
			return fmt.Errorf("persist JuiceFS virtiofsd identity: %v; child cleanup failed: %w", err, stopErr)
		}
		return fmt.Errorf("persist JuiceFS virtiofsd identity: %w", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case <-process.done:
			return errors.Join(errors.New("JuiceFS virtiofsd exited before socket readiness"), juicefsStopVirtiofsd(m))
		default:
		}
		if _, err := os.Stat(m.socket); err == nil {
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	return errors.Join(errors.New("JuiceFS virtiofsd socket did not become ready"), juicefsStopVirtiofsd(m))
}

func juicefsMountStillLive(m *juicefsVolumeMount) (string, bool) {
	if m == nil {
		return "", false
	}
	vmsMu.Lock()
	v := vms[m.meta.SandboxID]
	live := v != nil && v.epoch == m.epoch && v.apiSock != ""
	api := ""
	if live {
		api = v.apiSock
	}
	vmsMu.Unlock()
	return api, live
}

// juicefsHeldPlaceholderSource is the mount source of the read-only tmpfs the
// agent leaves behind after it unmounts a guest JuiceFS path. It is matched
// exactly, so nothing else the guest or another subsystem mounts is treated as
// agent-owned.
const juicefsHeldPlaceholderSource = "pt-held"

// juicefsHeldPlaceholderMountCommand mounts the unwritable barrier that must
// cover a JuiceFS mount path the moment its virtio-fs filesystem goes away.
// Without it the path falls back to the directory underneath, which lives on
// the sandbox's own root disk: guest writes then succeed, go nowhere a peer or
// a later attach can ever see, and are lost with the sandbox. A read-only
// tmpfs turns exactly that silent data loss into EROFS at the first write.
func juicefsHeldPlaceholderMountCommand(mountPath string) string {
	return "mount -t tmpfs -o ro,nosuid,nodev,noexec,size=4k,mode=0555 " + juicefsHeldPlaceholderSource + " " + shellQuote(mountPath)
}

// juicefsGuestMountStateScript classifies the topmost mount at mountPath as
// "present" (something is mounted there), "held" (only the agent's own
// read-only placeholder) or "absent". A virtio-fs entry anywhere in the stack
// is reported as present even when the guest has covered it, so a guest can
// never hide a live transport behind its own tmpfs.
func juicefsGuestMountStateScript(mountPath string) string {
	return "state=$(awk -v p=" + shellQuote(mountPath) + " '$2 == p { any = 1; src = $1; fs = $3; if ($3 == \"virtiofs\") vfs = 1 } " +
		"END { if (vfs) print \"present\"; else if (any && src == \"" + juicefsHeldPlaceholderSource + "\" && fs == \"tmpfs\") print \"held\"; " +
		"else if (any) print \"present\"; else print \"absent\" }' /proc/mounts) || exit 83; "
}

// juicefsUnmountGuestIfMounted treats only a readable mount table with no
// matching mount as absence. A command/IO failure is never converted into
// "already detached", which is what keeps a stale RW guest transport from
// being overwritten by replay.
//
// A successful unmount is always followed by the read-only placeholder. The
// unmount and the barrier are one step on purpose: any caller that reaches
// "the guest no longer holds this mount" must also be able to rely on "and the
// path cannot absorb writes onto the rootfs", including the replay paths that
// stop after this call because a later cleanup stage stayed uncertain.
func juicefsUnmountGuestIfMounted(sandboxID, mountPath string) (bool, error) {
	return juicefsUnmountGuestIfMountedWith(guestExec, sandboxID, mountPath)
}

// errJuiceFSGuestUnmountIndeterminate distinguishes "the guest never produced a
// verdict" from "the guest answered, and the answer was bad".
//
// The guest exec transport failing, or the in-VM agent answering with its
// unknown-status sentinel (exit_code -1: the command was killed at the timeout
// or its wait never produced a status), says NOTHING about the mount. Exit
// codes 82-86 do: the mount table was unreadable, the scan failed, umount(8)
// refused, the barrier could not be mounted, or the state was unclassifiable.
// Only the first class is worth asking again.
var errJuiceFSGuestUnmountIndeterminate = errors.New("the guest produced no mount verdict")

// juicefsGuestUnknownExitCode is the in-VM agent's "there is no status" value.
// It is not an exit code the probe script can ever produce.
const juicefsGuestUnknownExitCode = -1

// juicefsGuestUnmountScript builds the guest command for a mount whose backend
// is either still serving (`backendDead == false`) or provably gone.
//
// WHY THERE ARE TWO. `sync` and an ordinary `umount(2)` both have to talk to the
// virtio-fs server. When the server is gone the kernel waits for a reply that
// can never come, so BOTH block for ever — the in-VM agent's exec timeout fires
// and it answers with its unknown-status sentinel. That is exactly what a
// stop→start of a sandbox with a JuiceFS attachment produced, on every attempt:
//
//	[juicefs] guest unmount of /mnt/shared in sbx_… not confirmed: exit=-1 err=<nil> stderr=""
//
// and sandbox start read the missing answer as "the mount may still be held"
// and terminalised. Retrying cannot help: the guest is blocked in the kernel,
// not merely slow.
//
// For a dead backend the flush is meaningless (there is nothing on the far side
// to flush TO — those bytes were already lost with the daemon) and MNT_DETACH
// removes the mount from the namespace with no round trip at all. The read-only
// placeholder still goes over the path, so the guest still gets EROFS rather
// than silently writing onto its own root disk.
func juicefsGuestUnmountScript(mountPath string, backendDead bool) string {
	teardown := "sync; umount " + shellQuote(mountPath) + " || exit 84; "
	if backendDead {
		teardown = "umount -l " + shellQuote(mountPath) + " || exit 84; "
	}
	return "test -r /proc/mounts || exit 82; " + juicefsGuestMountStateScript(mountPath) +
		"case \"$state\" in " +
		"absent) printf absent ;; " +
		"held) printf absent ;; " +
		"present) " + teardown + juicefsHeldPlaceholderMountCommand(mountPath) + " || exit 85; printf present ;; " +
		"*) exit 86 ;; " +
		"esac"
}

func juicefsUnmountGuestIfMountedWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, mountPath string) (bool, error) {
	return juicefsUnmountGuestIfMountedMode(execFn, sandboxID, mountPath, false)
}

func juicefsUnmountGuestIfMountedMode(execFn func(string, []string, time.Duration) (any, error), sandboxID, mountPath string, backendDead bool) (bool, error) {
	script := juicefsGuestUnmountScript(mountPath, backendDead)
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, 15*time.Second)
	rm, ok := r.(map[string]any)
	if err != nil || !ok || exitCodeOf(rm) != 0 {
		// Every failure here used to collapse into one sentence, so a resume
		// that could never succeed was indistinguishable from a transient
		// timeout. The exit code says which branch failed: 82 unreadable
		// /proc/mounts, 83 mount-table scan, 84 umount, 85 placeholder mount,
		// 86 unknown state. Root-only journal, no tenant data in it.
		code := -1
		if ok {
			code = exitCodeOf(rm)
		}
		log.Printf("[juicefs] guest unmount of %s in %s not confirmed: exit=%d err=%v stderr=%q",
			mountPath, sandboxID, code, err, strings.TrimSpace(asString(rm["stderr"])))
		// A transport failure and the -1 unknown-status sentinel both mean the
		// guest never answered the question. Say so in the error so a caller
		// that can afford to ask again knows asking again is meaningful; a
		// caller that cannot still sees the same refusal it always did.
		if err != nil || !ok || code == juicefsGuestUnknownExitCode {
			return false, fmt.Errorf("guest mount absence/unmount was not confirmed: %w", errJuiceFSGuestUnmountIndeterminate)
		}
		return false, errors.New("guest mount absence/unmount was not confirmed")
	}
	switch strings.TrimSpace(asString(rm["stdout"])) {
	case "present":
		return true, nil
	case "absent":
		return false, nil
	default:
		return false, errors.New("guest mount preflight returned invalid evidence")
	}
}

func juicefsEnsureGuestUnmounted(sandboxID, mountPath string) error {
	_, err := juicefsUnmountGuestIfMounted(sandboxID, mountPath)
	return err
}

// Replay's first exec into a RESTORED guest gets its own budget.
//
// waitForGuestReady() proves the in-VM agent's vsock listener is up and that it
// answered a ping. It does not prove the guest can fork, exec and complete a
// shell pipeline: immediately after `--restore`, guest RAM is still being
// faulted in on demand and the first real command is by far the most expensive
// one the guest ever runs. Under load that command exceeded the 15 s exec
// timeout, the in-VM agent answered with its unknown-status sentinel, and
// recoverJuiceFSVolumesForSandbox turned "we did not get an answer" into a
// terminal `failed-start`: stopVMKeepDisk, max_attempts=1, box left down, and
// no retry anywhere. Reproduced twice on the two-host rig; the journal line was
//
//	[juicefs] guest unmount of /mnt/shared in sbx_… not confirmed: exit=-1 err=<nil> stderr=""
//
// which is precisely "the status is unknown", never "the mount is still held".
//
// Same reasoning as the volume-free start fixed above: an uncertain answer is
// only a failure once it is still uncertain after we have actually given the
// guest a chance. A determinate refusal (exit 82-86) still fails on the first
// attempt — nothing here weakens the fence that keeps a stale RW transport from
// being overwritten.
const (
	juicefsGuestReplayUnmountAttempts = 3
	juicefsGuestReplayUnmountBackoff  = 1500 * time.Millisecond
	juicefsGuestReplayReadyBudget     = 10 * time.Second
)

// juicefsGuestTransportBackendDead reports whether the virtio-fs daemon that
// backed this attachment is provably gone.
//
// Replay runs both after a sandbox START — where the previous boot's daemon was
// torn down with the VM, so the guest's surviving mount is a corpse — and after
// host-agent ADOPTION of a still-running Cloud Hypervisor, where the daemon can
// legitimately still be serving. The recorded pid/start pair is the same
// identity stopRecordedSharedVolumeProcess proves against, so the question is
// already answerable from evidence the host holds. No record at all means there
// is nothing that could be serving the mount.
func juicefsGuestTransportBackendDead(state juicefsAttachmentState) bool {
	if state.VirtiofsPID <= 0 || state.VirtiofsStart == 0 {
		return true
	}
	dead, err := sharedVolumeRecordedProcessConfirmedDead(state.VirtiofsPID, state.VirtiofsStart)
	// Anything short of PROOF of death keeps the strict teardown: a flush that
	// might still reach a live server is never skipped on a guess.
	return err == nil && dead
}

// PAUSE HAS THE SAME PROBLEM, AND IT IS THE HALF A TENANT ACTUALLY HITS.
//
// The budget above covers the first exec into a RESTORED guest. The stop that
// produced the restore has the identical exposure and did not have the identical
// treatment: quiesceJuiceFSVolumesForPause asked once, and one unanswered exec
// failed the whole sandbox.stop. Reproduced end to end on allen-metal against
// this head, 2026-09-13 11:26:53 —
//
//	cmd_01M2D8AAP1DH9YQ5ZZMWA9HNCQ  sandbox.stop  failed  attempts=1 max_attempts=1
//	  JuiceFS attachment vatt_… pause quiesce: guest mount absence/unmount was
//	  not confirmed: the guest produced no mount verdict
//
// after which the row reverted to `running` with an EMPTY tenant-visible error
// and the sandbox could not be stopped again by any route.
//
// Pause is on a tighter leash than replay: sandbox.stop's visibility timeout is
// hostPrefaultBudgetS(ramMb) + STOP_WORK_SLACK_S (hostCommandPolicy.ts), and the
// slack is what the CH pause, the snapshot and this quiesce all come out of. The
// budget here is therefore deliberately smaller than replay's — three asks a
// second apart, which is enough for a guest that was merely slow and cheap
// enough that a sandbox with several attachments still finishes inside the
// lease.
const (
	juicefsGuestPauseUnmountAttempts = 3
	juicefsGuestPauseUnmountBackoff  = 1 * time.Second
	juicefsGuestPauseReadyBudget     = 5 * time.Second
)

// SILENCE IS NOT PROOF, SO ASK A QUESTION THE GUEST CAN STILL ANSWER.
//
// When the replay unmount spends its whole budget without a verdict, two very
// different things look identical: a guest whose virtio-fs binding is dead (its
// umount is blocked in the kernel for ever, and no later start can fix it), and
// a perfectly healthy guest that was too slow to answer -- demand-faulting its
// restored RAM under load returns the in-VM agent's exec-timeout `-1`, which is
// the same sentinel. Treating the second as the first destroys a tenant's
// memory image on a blip.
//
// This script is the discriminator, and it is BOTH halves of the proof at once:
//
//   - If it answers at all, the guest can still exec, so silence was never the
//     explanation. If it does not answer, we learn nothing new and the verdict
//     stays indeterminate -- which keeps the image.
//   - What it answers says whether the binding is genuinely dead: the path is
//     mounted virtiofs on a tag whose sysfs instance is gone, or whose PCI
//     device does not read back the driver-bound status.
//
// It NEVER touches the mount path. Every read is /proc/mounts and /sys, because
// a lookup on a degraded virtio-fs mount is the hazard itself -- it blocks
// forever, which is exactly the state being diagnosed. `status` is a live read
// of the device_status register: a driver-bound healthy device reads 0x0000000f.
const (
	guestPoisonExitInventoryUnavailable = 90 // /proc or /sys unreadable: nothing can be established
	guestPoisonExitNotMounted           = 91 // nothing virtiofs at the path; not this failure
	guestPoisonExitLive                 = 92 // the tag's instance is present and its device reads healthy
	guestPoisonExitPoisoned             = 93 // mounted on an instance that is gone or not driver-bound
)

func juicefsGuestTransportPoisonScript(mountPath string) string {
	quoted := shellQuote(mountPath)
	return strings.Join([]string{
		"[ -r /proc/mounts ] || exit " + strconv.Itoa(guestPoisonExitInventoryUnavailable) + "; ",
		// The tag is the mount SOURCE, read out of the table rather than passed
		// in, so this cannot be pointed at a tag the guest does not actually use.
		"tag=$(awk -v p=" + quoted + " '$2 == p && $3 == \"virtiofs\" { print $1; exit }' /proc/mounts) || exit " +
			strconv.Itoa(guestPoisonExitInventoryUnavailable) + "; ",
		"[ -n \"$tag\" ] || exit " + strconv.Itoa(guestPoisonExitNotMounted) + "; ",
		"[ -d /sys/fs/virtiofs ] || exit " + strconv.Itoa(guestPoisonExitInventoryUnavailable) + "; ",
		// Find the instance advertising that tag. No instance at all means the
		// device the mount is bound to is gone: poisoned.
		//
		// AN ENTRY WE CANNOT READ IS NOT AN ENTRY THAT DOES NOT MATCH. Skipping
		// it would let "nothing matched" stand on an inventory that was never
		// fully read, and the verdict that follows discards the tenant's memory
		// image. A tag that exists and cannot be read makes the whole inventory
		// unavailable, which keeps the image. Only a vanished entry is skipped,
		// because a device removed mid-scan is genuinely not there.
		"found=''; ",
		"for d in /sys/fs/virtiofs/*; do ",
		"  [ -e \"$d\" ] || continue; ",
		"  [ -e \"$d/tag\" ] || continue; ",
		"  t=$(cat \"$d/tag\" 2>/dev/null) || exit " + strconv.Itoa(guestPoisonExitInventoryUnavailable) + "; ",
		"  if [ \"$t\" = \"$tag\" ]; then found=$d; break; fi; ",
		"done; ",
		"[ -n \"$found\" ] || exit " + strconv.Itoa(guestPoisonExitPoisoned) + "; ",
		// A live read of the device status register, not a cached attribute.
		"st=$(cat \"$found/device/status\" 2>/dev/null) || exit " + strconv.Itoa(guestPoisonExitInventoryUnavailable) + "; ",
		"case \"$st\" in 0x0000000f|0xf|15) exit " + strconv.Itoa(guestPoisonExitLive) + ";; esac; ",
		"exit " + strconv.Itoa(guestPoisonExitPoisoned) + "; ",
	}, "")
}

// juicefsGuestTransportPoisoned runs the discriminator above. It reports true
// ONLY on the proven-dead verdict; every other answer, and every failure to
// answer, leaves the caller's indeterminate verdict exactly as it was.
func juicefsGuestTransportPoisoned(
	execFn func(string, []string, time.Duration) (any, error),
	sandboxID, mountPath string,
) bool {
	r, err := execFn(sandboxID, []string{"sh", "-c", juicefsGuestTransportPoisonScript(mountPath)}, 15*time.Second)
	rm, ok := r.(map[string]any)
	if err != nil || !ok {
		return false
	}
	// The in-VM agent reports its own exec timeout as -1. A guest that cannot
	// answer THIS either is a guest that cannot exec, which is the transient
	// case, not the wedged one.
	return exitCodeOf(rm) == guestPoisonExitPoisoned
}

func juicefsUnmountGuestForReplay(sandboxID, mountPath string, backendDead bool) (bool, error) {
	return juicefsUnmountGuestForReplayWith(guestExec, waitForGuestReady, time.Sleep, sandboxID, mountPath, backendDead)
}

func juicefsUnmountGuestForReplayWith(
	execFn func(string, []string, time.Duration) (any, error),
	readyFn func(string, time.Duration) bool,
	sleepFn func(time.Duration),
	sandboxID, mountPath string,
	backendDead bool,
) (bool, error) {
	return juicefsUnmountGuestRetryingUnknownStatus(execFn, readyFn, sleepFn, sandboxID, mountPath, backendDead,
		juicefsGuestReplayUnmountAttempts, juicefsGuestReplayUnmountBackoff, juicefsGuestReplayReadyBudget)
}

// juicefsUnmountGuestForPause is the stop-side twin. The backing daemon is still
// serving at pause — that is the whole point of unmounting here rather than
// discovering the corpse after the restore — so the teardown is always the
// strict flush-and-unmount, never the lazy detach.
func juicefsUnmountGuestForPause(sandboxID, mountPath string) (bool, error) {
	return juicefsUnmountGuestForPauseWith(guestExec, waitForGuestReady, time.Sleep, sandboxID, mountPath)
}

func juicefsUnmountGuestForPauseWith(
	execFn func(string, []string, time.Duration) (any, error),
	readyFn func(string, time.Duration) bool,
	sleepFn func(time.Duration),
	sandboxID, mountPath string,
) (bool, error) {
	return juicefsUnmountGuestRetryingUnknownStatus(execFn, readyFn, sleepFn, sandboxID, mountPath, false,
		juicefsGuestPauseUnmountAttempts, juicefsGuestPauseUnmountBackoff, juicefsGuestPauseReadyBudget)
}

// juicefsUnmountGuestRetryingUnknownStatus is the one implementation of "ask
// again only when the guest did not answer". Replay and pause differ in their
// budgets and in whether the backend is known dead; they must not differ in what
// counts as an answer, so the classification lives here once.
//
// A determinate refusal (exit 82-86) returns on the first attempt with its class
// intact, and the exhausted-budget return keeps errJuiceFSGuestUnmountIndeterminate
// wrapped so a caller that can degrade knows it is allowed to.
func juicefsUnmountGuestRetryingUnknownStatus(
	execFn func(string, []string, time.Duration) (any, error),
	readyFn func(string, time.Duration) bool,
	sleepFn func(time.Duration),
	sandboxID, mountPath string,
	backendDead bool,
	attempts int,
	backoff, readyBudget time.Duration,
) (bool, error) {
	for attempt := 1; ; attempt++ {
		present, err := juicefsUnmountGuestIfMountedMode(execFn, sandboxID, mountPath, backendDead)
		if err == nil || !errors.Is(err, errJuiceFSGuestUnmountIndeterminate) {
			return present, err
		}
		if attempt >= attempts {
			// The budget is spent. Before handing back "no verdict", ask the one
			// question that separates a dead binding from a slow guest -- and
			// only on the replay side, where the backend is already known dead
			// and a poisoned verdict has somewhere to go.
			if backendDead && juicefsGuestTransportPoisoned(execFn, sandboxID, mountPath) {
				return false, fmt.Errorf("guest mount %s is bound to a virtio-fs device that is gone: %w", mountPath, errJuiceFSTransportPoisoned)
			}
			return false, err
		}
		log.Printf("[juicefs] guest %s gave no mount verdict for %s on attempt %d/%d; re-probing readiness and asking again",
			sandboxID, mountPath, attempt, attempts)
		sleepFn(backoff)
		// A guest that has gone away answers the readiness probe negatively, so
		// this also stops the retry loop from spending its whole budget on a VM
		// that is never going to answer.
		if !readyFn(sandboxID, readyBudget) {
			return false, err
		}
	}
}

var juicefsAttachmentExportMountState = sharedVolumeMountState
var juicefsAttachmentExportUnmount = unmountJuiceFSExport
var juicefsAttachmentScopeGone = sharedVolumeScopeGone
var juicefsAttachmentScopes = juicefsListAttachmentScopes

// An attachment can have multiple daemon generations. Generating a fresh unit
// name cannot prove that any of those existing processes has stopped.
func juicefsListAttachmentScopes(attachmentID string) ([]string, error) {
	prefix := "pt-svjfs-" + sharedVolumeTag(attachmentID) + "-"
	ctx, cancel := context.WithTimeout(context.Background(), sharedVolumeSystemctlTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", "list-units", "--all", "--plain", "--no-legend", "--no-pager", prefix+"*.scope").Output()
	if err != nil {
		return nil, errors.New("JuiceFS attachment scope inventory is unavailable")
	}
	var scopes []string
	for _, line := range strings.Split(string(out), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		scope := strings.TrimSuffix(fields[0], ".scope")
		if !strings.HasPrefix(scope, prefix) || !strings.HasSuffix(fields[0], ".scope") || !validSharedVolumeProcessScope(scope, "jfs") {
			return nil, errors.New("JuiceFS attachment scope inventory is invalid")
		}
		scopes = append(scopes, scope)
	}
	return scopes, nil
}

func juicefsProveAttachmentScopeAbsent(attachmentID string) error {
	scopes, err := juicefsAttachmentScopes(attachmentID)
	if err != nil {
		return err
	}
	state, stateErr := readJuiceFSAttachmentState(attachmentID)
	if stateErr == nil && state.VirtiofsScope != "" {
		scopes = append(scopes, state.VirtiofsScope)
	} else if stateErr != nil && !os.IsNotExist(stateErr) {
		return errors.New("JuiceFS attachment scope identity is unavailable")
	}
	for _, scope := range scopes {
		gone, _, err := juicefsAttachmentScopeGone(scope)
		if err != nil || !gone {
			return errors.New("JuiceFS virtiofsd scope absence is not proven")
		}
	}
	return nil
}

// juicefsEnsureAttachmentExportAbsent accepts only a mountinfo-proven absence.
// An umount response can be lost after the kernel has completed it, so read the
// exact mount state again before treating an error as uncertain. It never uses
// a lazy unmount.
func juicefsEnsureAttachmentExportAbsent(export string) error {
	_, _, mounted, err := juicefsAttachmentExportMountState(export)
	if err != nil {
		return errors.New("JuiceFS attachment export mount state is unavailable")
	}
	if !mounted {
		return nil
	}
	unmountErr := juicefsAttachmentExportUnmount(export)
	_, _, stillMounted, stateErr := juicefsAttachmentExportMountState(export)
	if stateErr != nil {
		return errors.New("JuiceFS attachment export unmount outcome is unavailable")
	}
	if !stillMounted {
		return nil
	}
	if unmountErr != nil {
		return errors.New("JuiceFS attachment export unmount was not confirmed")
	}
	return errors.New("JuiceFS attachment export remains mounted")
}

// juicefsRemoveAttachmentBase removes only the two host-created directory
// nodes after a mountinfo-proven unmount. It intentionally does not use
// RemoveAll: a still-mounted bind exposes the tenant's live directory at
// export, and recursive deletion of its parent would delete tenant data.
func juicefsRemoveAttachmentBase(base, export string) error {
	if filepath.Base(export) != "export" || filepath.Dir(export) != base {
		return errors.New("JuiceFS attachment export cleanup identity is invalid")
	}
	if err := juicefsEnsureAttachmentExportAbsent(export); err != nil {
		return err
	}
	if err := os.Remove(export); err != nil && !os.IsNotExist(err) {
		return errors.New("JuiceFS attachment export directory cannot be removed")
	}
	// virtiofsd is the only host-created sibling. Remove it by exact name only;
	// if any unexpected entry remains, preserve the whole base for recovery.
	if err := os.Remove(filepath.Join(base, "virtiofsd.log")); err != nil && !os.IsNotExist(err) {
		return errors.New("JuiceFS attachment transport log cannot be removed")
	}
	entries, err := os.ReadDir(base)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return errors.New("JuiceFS attachment base cannot be inspected")
	}
	if len(entries) != 0 {
		return errors.New("JuiceFS attachment base contains unrecognized recovery state")
	}
	if err := os.Remove(base); err != nil && !os.IsNotExist(err) {
		return errors.New("JuiceFS attachment base cannot be removed")
	}
	return nil
}

// juicefsGuestMountPresent answers "is the attachment's guest filesystem still
// there". The agent's own read-only placeholder is the proof that it is not,
// so it must read as absence: otherwise a held path would both fail every
// checkpoint readback and permanently block the detach absence proof. A
// virtio-fs entry at the path is still present even if something is stacked
// over it, so the placeholder can never mask a live transport.
func juicefsGuestMountPresent(sandboxID, mountPath string) (bool, error) {
	return juicefsGuestMountPresentWith(guestExec, sandboxID, mountPath)
}

func juicefsGuestMountPresentWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, mountPath string) (bool, error) {
	script := "test -r /proc/mounts || exit 82; " + juicefsGuestMountStateScript(mountPath) +
		"case \"$state\" in present) printf present ;; held|absent) printf absent ;; *) exit 86 ;; esac"
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, 15*time.Second)
	rm, ok := r.(map[string]any)
	if err != nil || !ok || exitCodeOf(rm) != 0 {
		return false, errors.New("guest mount absence is not readable")
	}
	switch strings.TrimSpace(asString(rm["stdout"])) {
	case "present":
		return true, nil
	case "absent":
		return false, nil
	default:
		return false, errors.New("guest mount absence returned invalid evidence")
	}
}

// juicefsGuestCheckpointFreeze deliberately uses fsfreeze rather than an
// unmount/detach.  Freeze flushes the guest page cache and blocks writes at the
// exact still-mounted virtio-fs filesystem, so a process cannot silently fall
// through to an uncovered directory while a clone is made.  If a guest kernel
// does not support fsfreeze for virtio-fs this returns an error and live-RW
// checkpointing is rejected; there is no unsafe detach fallback.
var juicefsGuestCheckpointFreeze = func(sandboxID, mountPath string, freeze bool) error {
	return juicefsGuestCheckpointFreezeWith(guestExec, sandboxID, mountPath, freeze)
}

func juicefsGuestCheckpointFreezeWith(execFn func(string, []string, time.Duration) (any, error), sandboxID, mountPath string, freeze bool) error {
	action, evidence := "-f", "frozen"
	if !freeze {
		action, evidence = "-u", "thawed"
	}
	script := "LC_ALL=C; export LC_ALL; command -v fsfreeze >/dev/null 2>&1 || exit 86; " +
		"awk -v p=" + shellQuote(mountPath) + " '$2 == p && $3 == \"virtiofs\" { ok = 1 } END { exit ok ? 0 : 87 }' /proc/mounts || exit $?; " +
		"result=$(fsfreeze " + action + " -- " + shellQuote(mountPath) + " 2>&1); rc=$?; " +
		"if [ \"$rc\" -eq 0 ]; then printf " + shellQuote(evidence) + "; else case \"$result\" in *': Operation not supported') printf unsupported ;; *) exit 88 ;; esac; fi"
	r, err := execFn(sandboxID, []string{"sh", "-c", script}, 20*time.Second)
	rm, ok := r.(map[string]any)
	if err == nil && ok && exitCodeOf(rm) == 0 && freeze && strings.TrimSpace(asString(rm["stdout"])) == "unsupported" {
		return errJuiceFSCheckpointUnsupported
	}
	if err != nil || !ok || exitCodeOf(rm) != 0 || strings.TrimSpace(asString(rm["stdout"])) != evidence {
		return errors.New("JuiceFS guest checkpoint freeze/thaw was not confirmed")
	}
	return nil
}

func juicefsCheckpointAttachmentMatches(m *juicefsVolumeMount, p juicefsCheckpointQuiesceRequest) bool {
	return m != nil && m.meta.AttachmentID == p.AttachmentID && m.meta.VolumeID == p.VolumeID &&
		m.meta.OrganizationID == p.OrganizationID && m.meta.SandboxID == p.SandboxID && m.meta.MountPath == p.MountPath &&
		m.meta.Subpath == p.Subpath && m.meta.Mode == p.Mode && m.meta.NamespaceFingerprint == p.NamespaceFingerprint &&
		m.meta.VolumeGeneration == p.VolumeGeneration && m.meta.AttachEpoch == p.AttachEpoch
}

func juicefsCheckpointQuiesceResult(p juicefsCheckpointQuiesceRequest, resumed bool) map[string]any {
	result := map[string]any{"attachmentId": p.AttachmentID, "volumeId": p.VolumeID, "volumeGeneration": p.VolumeGeneration, "attachEpoch": p.AttachEpoch, "checkpointLeaseId": p.CheckpointLeaseID}
	if resumed {
		result["resumed"] = true
	} else {
		result["quiesced"] = true
	}
	return result
}

// checkpointQuiesceJuiceFSAttachment makes a live RW attachment safely
// snapshot-ready without removing its guest mount/device/virtiofsd. Every
// irreversible boundary is persisted first; a lost response leaves guest
// writes blocked and CP fenced rather than risking a hidden write window.
func checkpointQuiesceJuiceFSAttachment(p juicefsCheckpointQuiesceRequest) (map[string]any, error) {
	if p.CheckpointProtocolVersion == 2 {
		return juicefsCheckpointQuiesceRuntime(p, juicefsRuntimeCheckpointIO)
	}
	if p.CheckpointProtocolVersion != 0 {
		return nil, errors.New("JuiceFS checkpoint protocol is unsupported")
	}
	if err := p.validated(); err != nil {
		return nil, err
	}
	unlock := juicefsAttachmentLock(p.AttachmentID)
	defer unlock()
	if prior, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID); err == nil {
		if prior.Protocol != "" {
			return nil, errors.New("JuiceFS checkpoint quiesce protocol is unsupported")
		}
		if juicefsCheckpointTerminal(prior) {
			if prior.OperationID == p.OperationID || prior.CheckpointLeaseID == p.CheckpointLeaseID {
				return nil, errors.New("JuiceFS checkpoint quiesce was already released")
			}
		} else if !juicefsCheckpointQuiesceStateMatches(prior, p) {
			return nil, errors.New("JuiceFS checkpoint quiesce conflicts with durable attachment identity")
		}
		if prior.State == "quiesced" {
			attachment, err := readJuiceFSAttachmentState(p.AttachmentID)
			if err != nil || !juicefsCheckpointBarrierMatchesAttachmentState(prior, attachment) ||
				juicefsProvePersistedAttachmentTransport(attachment, true, "active", "checkpoint_quiesced") != nil {
				return nil, juicefsPostEffectUncertain("checkpoint quiesce readback", errors.New("JuiceFS checkpoint barrier cannot be reproven"))
			}
			return juicefsCheckpointQuiesceResult(p, false), nil
		}
		if !juicefsCheckpointTerminal(prior) {
			return nil, juicefsPostEffectUncertain("checkpoint quiesce replay", errors.New("JuiceFS checkpoint barrier outcome is incomplete"))
		}
	} else if !os.IsNotExist(err) {
		return nil, errors.New("JuiceFS checkpoint quiesce state is unreadable")
	}
	v, ok := juicefsVolumes.Load(p.AttachmentID)
	if !ok || !juicefsCheckpointAttachmentMatches(v.(*juicefsVolumeMount), p) {
		return nil, errors.New("JuiceFS checkpoint quiesce requires the exact active RW attachment")
	}
	m := v.(*juicefsVolumeMount)
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), juicefsCheckpointQuiesceStateFor(p, "freezing")); err != nil {
		return nil, err
	}
	if err := juicefsGuestCheckpointFreeze(p.SandboxID, p.MountPath, true); err != nil {
		if errors.Is(err, errJuiceFSCheckpointUnsupported) {
			// EOPNOTSUPP is a definite no-effect result from FIFREEZE. Keep a
			// terminal tombstone for delayed-command fencing, not a forever
			// `freezing` record that blocks this sandbox's start/detach/delete.
			state := juicefsCheckpointQuiesceStateFor(p, "aborted")
			state.NoFreeze = true
			if saveErr := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), state); saveErr == nil {
				return nil, err
			}
		}
		return nil, juicefsPostEffectUncertain("checkpoint guest fsfreeze", err)
	}
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), juicefsCheckpointQuiesceStateFor(p, "frozen")); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint freeze durable evidence", err)
	}
	if err := remountJuiceFSExportReadOnly(m.export, true); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint host export read-only remount", err)
	}
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), juicefsCheckpointQuiesceStateFor(p, "host_readonly")); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint read-only durable evidence", err)
	}
	if err := juicefsSyncFS(m.export); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint host export flush", err)
	}
	present, err := juicefsGuestMountPresent(p.SandboxID, p.MountPath)
	if err != nil || !present {
		return nil, juicefsPostEffectUncertain("checkpoint guest mount readback", errors.New("JuiceFS checkpoint guest mount is no longer present"))
	}
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), juicefsCheckpointQuiesceStateFor(p, "quiesced")); err != nil {
		return nil, juicefsPostEffectUncertain("checkpoint quiesce durable evidence", err)
	}
	return juicefsCheckpointQuiesceResult(p, false), nil
}

// juicefsProvePersistedAttachmentTransport is the one synchronous positive
// proof for a live attachment. It reopens the durable state rather than
// trusting an in-memory mount, then proves exact pid/start + systemd scope,
// expected socket, bind mount/mode, Cloud Hypervisor device, and guest mount.
// `allowedStates` makes checkpoint resume explicit about its frozen lifecycle
// while ordinary attach/recovery reconstruction stays restricted to `active`.
func juicefsProvePersistedAttachmentTransport(expected juicefsAttachmentState, wantReadOnly bool, allowedStates ...string) error {
	if expected.Meta.AttachmentID == "" || expected.Meta.SandboxID == "" || expected.Meta.MountPath == "" || expected.VirtiofsPID <= 0 || expected.VirtiofsStart == 0 || expected.VirtiofsScope == "" {
		return errors.New("JuiceFS persisted attachment transport identity is incomplete")
	}
	state, err := readJuiceFSAttachmentState(expected.Meta.AttachmentID)
	if err != nil || !juicefsAttachmentIdentityMatches(state.Meta, expected.Meta) || state.VirtiofsPID != expected.VirtiofsPID || state.VirtiofsStart != expected.VirtiofsStart || state.VirtiofsScope != expected.VirtiofsScope {
		return errors.New("JuiceFS persisted attachment transport identity cannot be reproven")
	}
	allowed := false
	for _, candidate := range allowedStates {
		if state.RecoveryState == candidate {
			allowed = true
			break
		}
	}
	if !allowed {
		return errors.New("JuiceFS persisted attachment transport lifecycle is not eligible")
	}
	if !sharedVolumeRecordedProcessAlive(state.VirtiofsPID, state.VirtiofsStart) {
		return errors.New("JuiceFS persisted virtiofsd pid/start identity is not live")
	}
	scopeGone, _, err := juicefsAttachmentScopeGone(state.VirtiofsScope)
	if err != nil || scopeGone {
		return errors.New("JuiceFS persisted virtiofsd scope is not live")
	}
	vmsMu.Lock()
	vm := vms[state.Meta.SandboxID]
	api, jail := "", ""
	if vm != nil {
		api, jail = vm.apiSock, vm.jailDir
	}
	vmsMu.Unlock()
	socket := filepath.Join(jail, "juicefs-"+sharedVolumeTag(state.Meta.AttachmentID)+".sock")
	if api == "" || jail == "" {
		return errors.New("JuiceFS persisted virtiofsd socket identity is unavailable")
	}
	socketInfo, err := os.Lstat(socket)
	if err != nil || socketInfo.Mode()&os.ModeSocket == 0 {
		return errors.New("JuiceFS persisted virtiofsd socket is not live")
	}
	devicePresent, err := juicefsCHDevicePresent(api, state.Meta.AttachmentID)
	if err != nil || !devicePresent {
		return errors.New("JuiceFS persisted Cloud Hypervisor device is not live")
	}
	guestMounted, err := juicefsGuestMountPresent(state.Meta.SandboxID, state.Meta.MountPath)
	if err != nil || !guestMounted {
		return errors.New("JuiceFS persisted guest mount is not live")
	}
	return juicefsProveHostTransportExport(state, wantReadOnly)
}

// juicefsProveHostTransportExport is the host half of the proof above: the bind
// export exists and carries the write state the caller expects.
func juicefsProveHostTransportExport(state juicefsAttachmentState, wantReadOnly bool) error {
	export := filepath.Join(juicefsAttachmentRoot, state.Meta.AttachmentID, "export")
	_, _, exported, err := juicefsAttachmentExportMountState(export)
	if err != nil || !exported {
		return errors.New("JuiceFS persisted bind export is not live")
	}
	readOnly, err := juicefsExportReadOnly(export)
	if err != nil || readOnly != wantReadOnly {
		return errors.New("JuiceFS persisted bind export has unexpected write state")
	}
	return nil
}

func juicefsCheckpointResumeTransportLive(m *juicefsVolumeMount, wantReadOnly bool) error {
	if m == nil {
		return errors.New("checkpoint inherited virtiofsd identity is incomplete")
	}
	state, err := readJuiceFSAttachmentState(m.meta.AttachmentID)
	if err != nil || !juicefsAttachmentIdentityMatches(state.Meta, m.meta) || state.VirtiofsPID != m.pid || state.VirtiofsStart != m.start || state.VirtiofsScope != m.scope {
		return errors.New("checkpoint inherited virtiofsd identity cannot be reproven")
	}
	return juicefsProvePersistedAttachmentTransport(state, wantReadOnly, "active", "checkpoint_quiesced")
}

// juicefsCheckpointBarrierMatchesAttachmentState deliberately compares the
// whole export authority carried by the two independently durable records.
// A checkpoint barrier is not an ordinary attachment recovery hint: accepting
// a stale barrier for a later epoch could thaw a different guest export.
func juicefsCheckpointBarrierMatchesAttachmentState(barrier juicefsCheckpointQuiesceState, attachment juicefsAttachmentState) bool {
	meta := attachment.Meta
	return barrier.AttachmentID == meta.AttachmentID &&
		barrier.VolumeID == meta.VolumeID && barrier.OrganizationID == meta.OrganizationID &&
		barrier.SandboxID == meta.SandboxID && barrier.MountPath == meta.MountPath &&
		barrier.Subpath == meta.Subpath && barrier.Mode == meta.Mode &&
		barrier.NamespaceFingerprint == meta.NamespaceFingerprint &&
		barrier.VolumeGeneration == meta.VolumeGeneration && barrier.AttachEpoch == meta.AttachEpoch
}

// juicefsAdoptCheckpointQuiescedAttachment rehydrates only a *proven* frozen
// transport after an agent restart.  In particular it never calls guest
// umount, removes the vhost-user device, or restarts virtiofsd: doing any of
// those would turn a crash during a checkpoint into an uncovered guest path
// where writers can appear to succeed outside the cloned filesystem.
//
// The returned mount intentionally has no supervisor.  A frozen checkpoint
// transport may be resumed only by the exact lease-bound resume command; if
// it later dies before that command, the durable barrier remains a manual
// fence rather than silently becoming writable.
func juicefsAdoptCheckpointQuiescedAttachment(state juicefsAttachmentState, barrier juicefsCheckpointQuiesceState, api, jail string, epoch uint64) error {
	if barrier.Protocol == juicefsRuntimeCheckpointProtocol {
		return juicefsAdoptRuntimeCheckpointAttachment(state, barrier, api, jail, epoch)
	}
	if barrier.State != "quiesced" {
		return juicefsAdoptPendingCheckpointAttachment(state, barrier, api, jail, epoch)
	}
	if barrier.State != "quiesced" || state.Meta.Mode != "rw" || !juicefsCheckpointBarrierMatchesAttachmentState(barrier, state) {
		return errors.New("JuiceFS checkpoint barrier identity cannot be adopted")
	}
	if state.VirtiofsScope == "" || state.RootMountGeneration == "" || api == "" || jail == "" {
		return errors.New("JuiceFS checkpoint barrier transport identity is incomplete")
	}
	present, err := juicefsGuestMountPresent(state.Meta.SandboxID, state.Meta.MountPath)
	if err != nil || !present {
		return errors.New("JuiceFS checkpoint guest mount cannot be reproven")
	}
	export := filepath.Join(juicefsAttachmentRoot, state.Meta.AttachmentID, "export")
	_, _, mounted, err := juicefsAttachmentExportMountState(export)
	if err != nil || !mounted {
		return errors.New("JuiceFS checkpoint export cannot be reproven")
	}
	readOnly, err := juicefsExportReadOnly(export)
	if err != nil || !readOnly {
		return errors.New("JuiceFS checkpoint export is not read-only")
	}
	devicePresent, err := juicefsCHDevicePresent(api, state.Meta.AttachmentID)
	if err != nil || !devicePresent {
		return errors.New("JuiceFS checkpoint Cloud Hypervisor device cannot be reproven")
	}
	scopeGone, _, err := juicefsAttachmentScopeGone(state.VirtiofsScope)
	if err != nil || scopeGone {
		return errors.New("JuiceFS checkpoint virtiofsd scope cannot be reproven")
	}
	if !sharedVolumeRecordedProcessAlive(state.VirtiofsPID, state.VirtiofsStart) {
		return errors.New("JuiceFS checkpoint virtiofsd process identity cannot be reproven")
	}
	socket := filepath.Join(jail, "juicefs-"+sharedVolumeTag(state.Meta.AttachmentID)+".sock")
	if _, err := os.Stat(socket); err != nil {
		return errors.New("JuiceFS checkpoint virtiofsd socket cannot be reproven")
	}
	m := &juicefsVolumeMount{
		meta:                state.Meta,
		export:              export,
		socket:              socket,
		epoch:               epoch,
		generation:          state.Generation,
		rootMountGeneration: state.RootMountGeneration,
		pid:                 state.VirtiofsPID,
		start:               state.VirtiofsStart,
		scope:               state.VirtiofsScope,
		done:                make(chan struct{}),
	}
	if existing, loaded := juicefsVolumes.LoadOrStore(state.Meta.AttachmentID, m); loaded {
		if !juicefsAttachmentIdentityMatches(existing.(*juicefsVolumeMount).meta, state.Meta) {
			return errors.New("JuiceFS checkpoint barrier conflicts with an active attachment")
		}
	}
	if err := writeJuiceFSAttachmentRecoveryState(state, "checkpoint_quiesced"); err != nil {
		// Do not remove the newly adopted entry: it represents a real frozen
		// transport and is required for exact resume.  The command/status layer
		// will retain the recovery fence if durable state cannot be updated.
		return errors.New("JuiceFS checkpoint barrier recovery state cannot be persisted")
	}
	return nil
}

func juicefsVolumeCheckpointRWAttachmentsQuiesced(volumeID, checkpointLeaseID string) bool {
	attachments, err := juicefsPersistedAttachmentStates()
	if err != nil {
		return false
	}
	for _, attachment := range attachments {
		if attachment.Meta.VolumeID != volumeID || attachment.Meta.Mode != "rw" {
			continue
		}
		barrier, err := readJuiceFSCheckpointQuiesceState(attachment.Meta.AttachmentID)
		if err != nil || barrier.State != "quiesced" || barrier.CheckpointLeaseID != checkpointLeaseID ||
			barrier.AttachmentID != attachment.Meta.AttachmentID || barrier.AttachEpoch != attachment.Meta.AttachEpoch ||
			barrier.VolumeGeneration != attachment.Meta.VolumeGeneration || barrier.NamespaceFingerprint != attachment.Meta.NamespaceFingerprint ||
			barrier.Subpath != attachment.Meta.Subpath || barrier.Mode != "rw" {
			return false
		}
		if barrier.Protocol == juicefsRuntimeCheckpointProtocol {
			if barrier.RuntimeFence == nil || barrier.RuntimeFence.Drain == nil || !barrier.RuntimeFence.Drain.Sealed || !barrier.RuntimeFence.Drain.Drained {
				return false
			}
			continue
		}
		if barrier.Protocol != "" {
			return false
		}
		ro, err := juicefsExportReadOnly(filepath.Join(juicefsAttachmentRoot, attachment.Meta.AttachmentID, "export"))
		if err != nil || !ro {
			return false
		}
	}
	return true
}

var juicefsCHInfo = func(api string) ([]byte, error) {
	return chRemoteCtx(api, 15*time.Second, "info")
}

// The argument is the Cloud Hypervisor DEVICE ID, which is normally the
// attachment's stable tag but can be a `-rN` generation minted around a ghost —
// see juicefsCHFreeDeviceID.
var juicefsCHRemoveDevice = func(api, deviceID string) ([]byte, error) {
	return chRemoteCtx(api, 15*time.Second, "remove-device", deviceID)
}

// A hot-plugged virtio-fs device does NOT survive Cloud Hypervisor `--restore`
// as a removable device, but its identifier does.
//
// Measured on hardware, restoring a stopped sandbox that carried a JuiceFS
// attachment: the device tree still lists `ptsv-…`, `config.fs` is empty, and
// the two API calls that matter both refuse it —
//
//	remove-device ptsv-…  ->  DeviceManager(MissingPciDevice)
//	add-fs id=ptsv-…      ->  DeviceManager(IdentifierNotUnique("ptsv-…"))
//
// so the identifier is permanently taken for the life of that VM. That node is
// a GHOST: restored with its id and its PCI BDF, but with no PCI device handle
// behind it.
//
// WHAT THE GHOST DOES TO THE GUEST, and why minting `ptsv-…-rN` around it was
// the defect rather than the workaround. Read from inside a deliberately wedged
// guest, before and after the restore:
//
//	BEFORE  virtio4 devid=0x001a status=0x0000000f pci=0000:00:05.0 tag=ptsv-6ae2bda2…
//	AFTER   virtio4 devid=0x001a status=0x0000000f pci=0000:00:05.0 tag=ptsv-6ae2bda2…
//	config bytes 0-3 at 0000:00:05.0 = f4 1a 5a 10  -> vendor 0x1af4 device 0x105a
//	PCI functions present: 6, unchanged -- no new slot was ever added
//
// Cloud Hypervisor does not reserve a ghost's slot (the node carries no PCI
// handle), so the lowest free slot for the replacement is the ghost's own. The
// guest already has a pci_dev there; an ACPI hot-plug notification for a slot
// it considers populated does not re-probe it. From the guest's side NOTHING
// changed — same slot, same vendor/device, driver status still DRIVER_OK —
// while the BAR underneath moved. Its MMIO lands on an unregistered address and
// every request hangs.
//
// So the old comment here ("the guest-visible TAG is unchanged, so what the
// guest mounts is exactly as before") was exactly right and exactly the bug:
// the guest mounted precisely as before — onto the corpse — and the agent
// reported the attachment published. The `-rN` allocator is gone. An identifier
// the guest may still be bound to is now either REPAIRED (the guest is made to
// re-probe the real device now at that BDF: juicefs_ghost_repair.go) or
// REFUSED. It is never routed around.
func juicefsCHDeviceIsGhost(output string) bool {
	return strings.Contains(strings.ToLower(output), "missing pci device")
}

func juicefsCHDeviceFamilyMember(id, tag string) bool {
	return id == tag || strings.HasPrefix(id, tag+"-r")
}

// errJuiceFSTransportPoisoned means Cloud Hypervisor still advertises an
// identifier in this attachment's family that it cannot remove, so the guest
// holds a virtio-fs binding for this tag that points at a device which is gone.
// Publishing over it would hand the guest a corpse and call it success.
var errJuiceFSTransportPoisoned = errors.New("the restored guest holds a dead virtio-fs binding for this attachment's tag")

// errJuiceFSDeviceUnplugUnproven means the pause could not PROVE the
// attachment's virtio-fs device had left the guest before the memory snapshot.
// A memory image that still advertises a ptsv-* device restores a dead binding,
// so the stop degrades to disk-only rather than write one.
var errJuiceFSDeviceUnplugUnproven = errors.New("the attachment's virtio-fs device could not be proven removed before the snapshot")

// juicefsCHGhostRepairDeviceID mints the ONE identifier a ghost repair may use.
//
// This is deliberately NOT a general allocator. It exists only for
// juicefsPublishDeviceIdentity's repair branch, which must afterwards prove the
// guest re-probed the device (juicefsRepairGuestVirtiofsBinding) and must fail
// closed if it did not. Nothing else may mint an identifier that is not the
// attachment's own tag. The family shape (`<tag>-rN`) is kept so
// juicefsCHDeviceFamilyMember still sweeps both these and the debris left by
// agents that ran the old routing.
func juicefsCHGhostRepairDeviceID(taken []string, tag string) string {
	free := func(id string) bool {
		for _, t := range taken {
			if t == id {
				return false
			}
		}
		return true
	}
	for n := 1; n <= 8; n++ {
		if id := tag + "-r" + strconv.Itoa(n); free(id) {
			return id
		}
	}
	return ""
}

// juicefsCHAddFSDeviceID reads the VM's current identifier registry and returns
// the id for a fresh add-fs. It returns the attachment's own tag, or refuses.
//
// It is called only AFTER juicefsRemoveStaleCHDevice has swept the family, so
// anything still standing is a ghost, and a ghost means the guest cannot be
// handed this tag safely. Fail closed; the caller decides whether a repair is
// permitted.
func juicefsCHAddFSDeviceID(api, attachmentID string) (string, error) {
	tag := sharedVolumeTag(attachmentID)
	taken, err := juicefsCHTakenDeviceIdentifiers(api)
	if err != nil {
		return "", err
	}
	for _, id := range taken {
		if juicefsCHDeviceFamilyMember(id, tag) {
			log.Printf("[host-agent] JuiceFS attachment %s: Cloud Hypervisor still holds identifier %s after cleanup; the guest is bound to a device that is gone and a replacement at the same PCI slot would not be re-probed", attachmentID, id)
			return "", errJuiceFSTransportPoisoned
		}
	}
	return tag, nil
}

func juicefsCHTakenDeviceIdentifiers(api string) ([]string, error) {
	info, err := juicefsCHInfo(api)
	if err != nil {
		return nil, err
	}
	return juicefsCHDeviceIdentifiers(info)
}

// juicefsCHConfiguredFSTags parses only the running config's fs[].tag list
// out of a `ch-remote info` reply. Matching against the parsed tag list
// (rather than substring-matching the entire info blob) is deliberate: the
// attachment tag can otherwise appear inside unrelated fields -- a serial, a
// device-tree string -- and read as a live device that was never attached.
func juicefsCHConfiguredFSTags(info []byte) ([]string, error) {
	var payload struct {
		Config struct {
			Fs []struct {
				Tag string `json:"tag"`
			} `json:"fs"`
		} `json:"config"`
	}
	if err := json.Unmarshal(info, &payload); err != nil {
		return nil, err
	}
	tags := make([]string, 0, len(payload.Config.Fs))
	for _, fs := range payload.Config.Fs {
		tags = append(tags, fs.Tag)
	}
	return tags, nil
}

// juicefsCHDeviceIdentifiers is every name Cloud Hypervisor currently considers
// TAKEN for this VM: the fs tags in its running config AND the node ids in its
// device tree.
//
// THE TWO DISAGREE AFTER A RESTORE, and that is what made a stop→start of a
// sandbox with a JuiceFS attachment unrecoverable. On a running VM the
// hot-plugged device appears in `config.fs`, so the stale-device probe saw it
// and removed it. On a VM brought back with `--restore`, `config.fs` comes back
// EMPTY while the device tree still carries the node — so the probe reported
// "absent", no remove-device was issued, and the rebuilt attachment's `add-fs`
// was rejected by the identifier registry:
//
//	ERROR vmm/src/lib.rs -- Error when adding new fs to the VM:
//	  DeviceManager(IdentifierNotUnique("ptsv-…"))
//
// which the agent reported as an uncertain post-effect and sandbox start
// terminalised. Measured on the rig: the CH journal shows VmInfo at 18.109s
// followed straight by VmAddFs at 18.573s, with no VmRemoveDevice between them.
//
// The device tree is the registry's own view, so asking it is what makes the
// probe answer the question `add-fs` is actually going to ask.
func juicefsCHDeviceIdentifiers(info []byte) ([]string, error) {
	tags, err := juicefsCHConfiguredFSTags(info)
	if err != nil {
		return nil, err
	}
	var tree struct {
		DeviceTree map[string]json.RawMessage `json:"device_tree"`
	}
	if err := json.Unmarshal(info, &tree); err != nil {
		return nil, err
	}
	for id := range tree.DeviceTree {
		tags = append(tags, id)
	}
	return tags, nil
}

func juicefsCHDevicePresent(api, attachmentID string) (bool, error) {
	info, err := juicefsCHInfo(api)
	if err != nil {
		return false, err
	}
	ids, err := juicefsCHDeviceIdentifiers(info)
	if err != nil {
		return false, err
	}
	want := sharedVolumeTag(attachmentID)
	for _, id := range ids {
		if id == want {
			return true, nil
		}
	}
	return false, nil
}

// juicefsCHDeviceAbsencePollInterval/Deadline bound how long
// juicefsRemoveStaleCHDevice waits for Cloud Hypervisor to retire a device
// after an accepted remove-device. CH PCI hot-unplug is asynchronous -- CH
// accepts the API call, then the guest ACPI-ejects the device a moment
// later -- so the device can still be advertised for a short window after a
// successful call returns. An instant readback races that window and is not
// evidence of failure: proven live, a sandbox with 4 wedged "detaching"
// attachments reported `fs entries: 0` on inspection once given time.
// Overridable by tests.
var (
	juicefsCHDeviceAbsencePollInterval = 200 * time.Millisecond
	juicefsCHDeviceAbsencePollDeadline = 15 * time.Second
)

// juicefsRemoveStaleCHDevice proves the inventory before and after removal.
// A fresh guest after a normal sandbox stop has neither mount nor device; that
// is safe. A readable guest with a leftover vhost-user device is also safe to
// detach, but an unreadable CH inventory always fences recovery instead.
// The failure modes below are deliberately reported as distinct log lines.
// They have different operator responses -- an unreachable CH API, a
// rejected remove-device, and a device CH still advertises after the bounded
// post-removal poll -- and collapsing them into the single caller-visible
// "device cleanup is uncertain" left the actual cause undiagnosable.
// juicefsRemoveStaleCHDevice retires every device Cloud Hypervisor still holds
// for this attachment before a replacement transport is published.
//
// A GHOST — an identifier left by a restore whose PCI device was never
// re-created — is not a failure and never becomes one: it cannot be removed by
// anything, and juicefsCHAddFSDeviceID routes the replacement around it. Fencing
// recovery on it is what made a stop→start of a sandbox with a JuiceFS
// attachment fail permanently. Every OTHER refusal is still terminal, and a
// device that is genuinely removable must still be proven gone.
func juicefsRemoveStaleCHDevice(api, attachmentID string) error {
	_, err := juicefsRemoveStaleCHDeviceReportingGhosts(api, attachmentID)
	return err
}

// juicefsProveCHDeviceGoneForPause is the STRICT variant, used only before a
// memory snapshot. Here a ghost is not something to route around: it is proof
// that this guest's virtio-fs binding is already dead, so the image about to be
// written would restore it. Anything short of "the whole family is absent from
// Cloud Hypervisor's device tree" is errJuiceFSDeviceUnplugUnproven, and
// pause.go turns that into a disk-only stop rather than a poisoned image.
func juicefsProveCHDeviceGoneForPause(api, attachmentID string) error {
	ghosts, err := juicefsRemoveStaleCHDeviceReportingGhosts(api, attachmentID)
	if err != nil {
		return fmt.Errorf("%w: %v", errJuiceFSDeviceUnplugUnproven, err)
	}
	if len(ghosts) > 0 {
		return fmt.Errorf("%w: Cloud Hypervisor cannot remove %s", errJuiceFSDeviceUnplugUnproven, strings.Join(ghosts, ", "))
	}
	// juicefsRemoveStaleCHDeviceReportingGhosts already polled the tree to
	// absence for everything it removed. Read it once more so "nothing was
	// removed" and "everything removed is gone" are the same assertion: the
	// family must not appear at all.
	taken, err := juicefsCHTakenDeviceIdentifiers(api)
	if err != nil {
		return fmt.Errorf("%w: %v", errJuiceFSDeviceUnplugUnproven, err)
	}
	tag := sharedVolumeTag(attachmentID)
	for _, id := range taken {
		if juicefsCHDeviceFamilyMember(id, tag) {
			return fmt.Errorf("%w: Cloud Hypervisor still advertises %s", errJuiceFSDeviceUnplugUnproven, id)
		}
	}
	return nil
}

func juicefsRemoveStaleCHDeviceReportingGhosts(api, attachmentID string) ([]string, error) {
	tag := sharedVolumeTag(attachmentID)
	info, err := juicefsCHInfo(api)
	if err != nil {
		log.Printf("[host-agent] JuiceFS device cleanup for %s: pre-removal inventory unreadable: %v", attachmentID, err)
		return nil, errors.New("JuiceFS Cloud Hypervisor device inventory is unavailable")
	}
	ids, err := juicefsCHDeviceIdentifiers(info)
	if err != nil {
		log.Printf("[host-agent] JuiceFS device cleanup for %s: pre-removal inventory unreadable: %v", attachmentID, err)
		return nil, errors.New("JuiceFS Cloud Hypervisor device inventory is unavailable")
	}
	ghosts := map[string]bool{}
	removed := 0
	for _, id := range ids {
		if !juicefsCHDeviceFamilyMember(id, tag) {
			continue
		}
		out, removeErr := juicefsCHRemoveDevice(api, id)
		if removeErr == nil {
			removed++
			continue
		}
		// CH can reply to remove-device after the device has already left the
		// running config -- a retry racing an earlier accepted removal, or a
		// guest-triggered eject that beat this call. The object_fuse
		// shared-volume detach path (chRemoveSharedFS) tolerates the identical
		// class of reply as success; do the same rather than fencing recovery
		// on a device that is already gone.
		if sharedVolumeFSDeviceAlreadyAbsent(string(out)) {
			continue
		}
		if juicefsCHDeviceIsGhost(string(out)) {
			log.Printf("[host-agent] JuiceFS device cleanup for %s: %s is a restored identifier with no PCI device; the guest is still bound to it", attachmentID, id)
			ghosts[id] = true
			continue
		}
		log.Printf("[host-agent] JuiceFS device cleanup for %s: remove-device %s was rejected: %v", attachmentID, id, removeErr)
		return nil, errors.New("JuiceFS Cloud Hypervisor device removal was not confirmed")
	}
	if removed == 0 {
		return juicefsSortedKeys(ghosts), nil
	}
	deadline := time.Now().Add(juicefsCHDeviceAbsencePollDeadline)
	for {
		info, err = juicefsCHInfo(api)
		if err == nil {
			ids, err = juicefsCHDeviceIdentifiers(info)
		}
		if err != nil {
			log.Printf("[host-agent] JuiceFS device cleanup for %s: post-removal inventory unreadable: %v", attachmentID, err)
			return nil, errors.New("JuiceFS Cloud Hypervisor device absence is not proven")
		}
		lingering := false
		for _, id := range ids {
			if juicefsCHDeviceFamilyMember(id, tag) && !ghosts[id] {
				lingering = true
				break
			}
		}
		if !lingering {
			return juicefsSortedKeys(ghosts), nil
		}
		if !time.Now().Before(deadline) {
			log.Printf("[host-agent] JuiceFS device cleanup for %s: device still advertised after an accepted remove-device", attachmentID)
			return nil, errors.New("JuiceFS Cloud Hypervisor device absence is not proven")
		}
		time.Sleep(juicefsCHDeviceAbsencePollInterval)
	}
}

// juicefsProveAttachmentTransportAbsent checks the I/O-capable parts of an
// attachment without treating a stale state file as an active mount. This is
// used to finish an interrupted detach only after every guest/device/scope and
// bind export is negatively proven.
func juicefsProveAttachmentTransportAbsent(p juicefsDetachRequest) error {
	vmsMu.Lock()
	vm := vms[p.SandboxID]
	api := ""
	if vm != nil {
		api = vm.apiSock
	}
	vmsMu.Unlock()
	if api == "" {
		if !juicefsDetachSandboxAbsent(p.SandboxID) {
			return errors.New("JuiceFS guest/device absence cannot be proven without its running sandbox")
		}
	} else {
		present, err := juicefsGuestMountPresent(p.SandboxID, p.MountPath)
		if err != nil || present {
			return errors.New("JuiceFS guest mount absence is not proven")
		}
		devicePresent, err := juicefsCHDevicePresent(api, p.AttachmentID)
		if err != nil || devicePresent {
			return errors.New("JuiceFS Cloud Hypervisor device absence is not proven")
		}
	}
	export := filepath.Join(juicefsAttachmentRoot, p.AttachmentID, "export")
	if _, _, mounted, err := juicefsAttachmentExportMountState(export); err != nil || mounted {
		return errors.New("JuiceFS bind export absence is not proven")
	}
	if err := juicefsProveAttachmentScopeAbsent(p.AttachmentID); err != nil {
		return err
	}
	return nil
}

func juicefsDetachStateMatchesRequest(state juicefsAttachmentState, p juicefsDetachRequest) bool {
	m := state.Meta
	// Quota is intentionally absent: an online resize changes it globally
	// without changing this attachment's authorization or epoch.
	return m.AttachmentID == p.AttachmentID && m.VolumeID == p.VolumeID && m.OrganizationID == p.OrganizationID && m.SandboxID == p.SandboxID && m.MountPath == p.MountPath && m.NamespaceFingerprint == p.NamespaceFingerprint && m.VolumeGeneration == p.VolumeGeneration && m.AttachEpoch == p.AttachEpoch
}

// juicefsFinalizeDetachedAttachment is the exact-op replay path after the
// guest/device/export side effects have already completed but a local state
// removal/fsync response was lost. It never removes a state record until it
// proves the record belongs to the same attachment epoch and transport absence
// is complete.
func juicefsFinalizeDetachedAttachment(p juicefsDetachRequest) error {
	state, err := readJuiceFSAttachmentState(p.AttachmentID)
	if err == nil && !juicefsDetachStateMatchesRequest(state, p) {
		return errors.New("JuiceFS detached attachment state conflicts with replay identity")
	}
	if err != nil && !os.IsNotExist(err) {
		return errors.New("JuiceFS attachment state cannot be inspected")
	}
	if err := juicefsDetachTransportAbsent(p); err != nil {
		return err
	}
	export := filepath.Join(juicefsAttachmentRoot, p.AttachmentID, "export")
	if err := juicefsRemoveAttachmentBase(filepath.Dir(export), export); err != nil {
		return err
	}
	if err := juicefsRecordDetachedCheckpointAbsence(p); err != nil {
		return err
	}
	// Transport is gone, but the durable identity must remain discoverable
	// until the shared marker is retracted through the same healthy namespace.
	if err := juicefsDetachRemoveMarker(p); err != nil {
		return err
	}
	if err := juicefsRemoveAttachmentState(p.AttachmentID); err != nil {
		return err
	}
	if err := juicefsProveAttachmentAbsent(p); err != nil {
		return err
	}
	// Keep both recovery indexes until shared-fence retraction and the final
	// absence proof succeed. An unavailable namespace must not erase the
	// in-memory entry while its durable identity still requires a retry.
	juicefsVolumes.Delete(p.AttachmentID)
	return nil
}

// Prove the negative before accepting a detach retry whose in-memory and
// durable attachment records are both missing. A missing JSON file alone is
// never evidence: an untracked RW device could otherwise survive corruption or
// a lost response. We require the guest mount table, CH device inventory, the
// scoped daemon and exact bind export all to be absent.
func juicefsProveAttachmentAbsent(p juicefsDetachRequest) error {
	if _, err := os.Stat(juicefsAttachmentStatePath(p.AttachmentID)); err == nil {
		return errors.New("JuiceFS attachment state still exists")
	} else if !os.IsNotExist(err) {
		return errors.New("JuiceFS attachment state cannot be inspected")
	}
	if err := juicefsDetachTransportAbsent(p); err != nil {
		return err
	}
	export := filepath.Join(juicefsAttachmentRoot, p.AttachmentID, "export")
	if _, err := os.Lstat(filepath.Dir(export)); err == nil {
		return errors.New("JuiceFS per-attachment export directory still exists")
	} else if !os.IsNotExist(err) {
		return errors.New("JuiceFS per-attachment export cannot be inspected")
	}
	return nil
}

func juicefsStopVirtiofsd(m *juicefsVolumeMount) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	m.stopping = true
	process, pid, start, scope := m.process, m.pid, m.start, m.scope
	m.mu.Unlock()
	if process == nil {
		return stopRecordedSharedVolumeProcess(pid, start, scope)
	}
	return stopJuiceFSVirtiofsProcess(process)
}

// juicefsFailClosedOnPoisonedTransport records the ONE durable state that says
// "this attachment cannot be published into this guest incarnation", and returns
// the sentinel so the start handler can report it and rewrite the stop snapshot.
//
// It is REPLAYABLE, and that distinction matters: replay_required means the
// agent is unsure what it left behind, checkpoint_manual_required means a human
// must look. transport_poisoned means the host knows exactly what is wrong --
// the guest's virtio-fs binding is dead -- and knows the remedy, which is a
// cold boot the very next start performs. Recovery treats it like `active`.
func juicefsFailClosedOnPoisonedTransport(m *juicefsVolumeMount, cause error) error {
	message := cause.Error()
	if len(message) > 500 {
		message = message[:500]
	}
	if err := writeJuiceFSAttachmentState(m, "transport_poisoned", message); err != nil {
		log.Printf("[host-agent] JuiceFS attachment %s: could not persist the poisoned-transport state: %v", m.meta.AttachmentID, err)
	}
	log.Printf("[host-agent] JuiceFS attachment %s at %s: %v", m.meta.AttachmentID, m.meta.MountPath, cause)
	return cause
}

func juicefsMarkRecovery(m *juicefsVolumeMount, state string, err error) {
	message := ""
	if err != nil {
		message = "transport recovery failed; replay required"
	}
	_ = writeJuiceFSAttachmentState(m, state, message)
}

// juicefsRecoverTransport performs recovery only after it proves the old guest
// mount and CH device have been removed. Any ambiguous response leaves a
// durable replay-required state and no new daemon is attached to the guest.
func juicefsRecoverTransport(m *juicefsVolumeMount, cpu, ram int) error {
	if err := juicefsCheckpointAllowsTransportRecovery(m.meta.AttachmentID); err != nil {
		return err
	}
	api, live := juicefsMountStillLive(m)
	if !live {
		return errors.New("sandbox lifecycle identity changed")
	}
	_, err := juicefsUnmountGuestIfMounted(m.meta.SandboxID, m.meta.MountPath)
	if err != nil {
		return err
	}
	if err := juicefsRemoveStaleCHDevice(api, m.meta.AttachmentID); err != nil {
		return err
	}
	if err := startJuiceFSVirtiofsd(m, cpu, ram); err != nil {
		return err
	}
	// No repair branch here on purpose. This path respawns a daemon under a
	// guest that has been running all along, so no restore has happened and a
	// ghost is impossible; if one is somehow present the guest is bound to
	// something that is gone and a republished device cannot fix it from the
	// host side. Fail closed and let the start path, which can prove the guest
	// re-probed, own the repair.
	deviceID, deviceErr := juicefsCHAddFSDeviceID(api, m.meta.AttachmentID)
	if deviceErr != nil {
		_ = juicefsStopVirtiofsd(m)
		if errors.Is(deviceErr, errJuiceFSTransportPoisoned) {
			return juicefsFailClosedOnPoisonedTransport(m, deviceErr)
		}
		return errors.New("Cloud Hypervisor replacement device identity is unavailable")
	}
	if _, err := chRemoteCtx(api, 15*time.Second, "add-fs", fmt.Sprintf("id=%s,tag=%s,socket=%s,num_queues=1,queue_size=1024", deviceID, sharedVolumeTag(m.meta.AttachmentID), m.socket)); err != nil {
		_ = juicefsStopVirtiofsd(m)
		return errors.New("Cloud Hypervisor replacement add-fs failed")
	}
	// A transport recovery is by definition a republication of a tag this host
	// has already published into this live guest, so a mount at the path that
	// does not answer may legitimately be diagnosed as a dead binding here.
	if err := mountSharedVolumeInGuest(m.meta.SandboxID, m.meta.MountPath, sharedVolumeTag(m.meta.AttachmentID), m.meta.Mode, true); err != nil {
		_, _ = juicefsCHRemoveDevice(api, deviceID)
		_ = juicefsStopVirtiofsd(m)
		return err
	}
	return writeJuiceFSAttachmentState(m, "active", "")
}

func juicefsSuperviseVirtiofs(m *juicefsVolumeMount, cpu, ram int) {
	defer close(m.done)
	const maxRespawns = 3
	for attempt := 0; ; attempt++ {
		m.mu.Lock()
		process := m.process
		m.mu.Unlock()
		if process == nil {
			return
		}
		<-process.done
		// Reaping never needs this lock. Recovery does: a device disconnect can
		// arrive while detach holds it, before detach has requested daemon stop.
		// Recheck the exact generation and stop intent only after that operation
		// has finished, so a stale supervisor cannot remount or rewrite its state.
		unlock := juicefsAttachmentLock(m.meta.AttachmentID)
		m.mu.Lock()
		stopping := m.stopping
		current := m.process == process && m.generation == process.generation
		m.mu.Unlock()
		active, ok := juicefsVolumes.Load(m.meta.AttachmentID)
		if stopping || !current || !ok || active != m {
			unlock()
			return
		}
		if err := juicefsCheckpointAllowsTransportRecovery(m.meta.AttachmentID); err != nil {
			juicefsMarkRecovery(m, "checkpoint_manual_required", err)
			unlock()
			return
		}
		if err := stopRecordedSharedVolumeProcess(process.pid, process.start, process.scope); err != nil {
			juicefsMarkRecovery(m, "replay_required", err)
			unlock()
			return
		}
		if attempt >= maxRespawns {
			juicefsMarkRecovery(m, "replay_required", errors.New("bounded transport recovery exhausted"))
			unlock()
			return
		}
		juicefsMarkRecovery(m, "recovering", nil)
		if err := juicefsRecoverTransport(m, cpu, ram); err != nil {
			juicefsMetricCounters.recovery.Add(1)
			juicefsMarkRecovery(m, "replay_required", err)
			unlock()
			return
		}
		unlock()
	}
}

// juicefsSuperviseAdoptedVirtiofs monitors an inherited virtiofsd that this
// process cannot Wait on. It never guesses a replacement transport: loss of
// the recorded pid/start identity is durable replay-required evidence, so CP
// can rebuild the exact attachment rather than exposing an unsupervised mount.
// It is started only after a restart-adopted checkpoint barrier is durably
// resumed; ordinary spawned daemons remain owned by juicefsSuperviseVirtiofs.
func juicefsSuperviseAdoptedVirtiofs(m *juicefsVolumeMount) {
	defer close(m.done)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		// Detach must be allowed to stop a non-child daemon without a stale
		// watcher recreating its JSON or opening a recovery incident afterward.
		// Scope liveness alone does not establish ownership of this attachment.
		unlock := juicefsAttachmentLock(m.meta.AttachmentID)
		m.mu.Lock()
		stopping, cmd, pid, start := m.stopping, m.cmd, m.pid, m.start
		m.mu.Unlock()
		active, owned := juicefsVolumes.Load(m.meta.AttachmentID)
		if stopping || cmd != nil || !owned || active != m {
			unlock()
			return
		}
		if !sharedVolumeRecordedProcessAlive(pid, start) {
			juicefsMarkRecovery(m, "replay_required", errors.New("adopted JuiceFS virtiofsd liveness was lost"))
			juicefsRecordAdoptedTransportLoss(m)
			unlock()
			return
		}
		unlock()
		<-ticker.C
	}
}

// juicefsRecordAdoptedTransportLoss promotes a non-child daemon death out of
// host-local replay_required state into the existing CP-visible root-recovery
// envelope. RW transports additionally enter strict quota repair because a
// lost virtiofsd can leave a guest write response ambiguous; RO transports use
// the exact root-transport child inventory. The root client itself remains
// mounted, so previous/root generation are intentionally equal: this is a
// transport-loss epoch, not fabricated FUSE-generation evidence.
func juicefsRecordAdoptedTransportLoss(m *juicefsVolumeMount) {
	if m == nil {
		return
	}
	previous := m.rootMountGeneration
	if juicefsPublicRootGeneration(previous) == "0" {
		previous = juicefsAgentRecoveryGeneration
	}
	incidentID := juicefsRecoveryIncidentForRoot(previous)
	juicefsRootMountState.Lock()
	juicefsRootMountState.fenced = true
	juicefsRootMountState.Unlock()
	complete := true
	if m.meta.Mode == "rw" {
		if err := juicefsMarkQuotaRepairRequiredForIncident(m.meta, incidentID, previous); err != nil {
			complete = false
		} else if err := juicefsSetQuotaRecoveryRootGeneration(incidentID, previous); err != nil {
			complete = false
		}
	} else if err := juicefsWriteRootTransportRecovery(m.meta, incidentID, previous, previous); err != nil {
		complete = false
	}
	if err := juicefsWriteRootRecoveryIncident(incidentID, previous, previous, complete); err != nil {
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced = true
		juicefsRootMountState.Unlock()
	}
}

// juicefsMountMatchesDetachRequest is the identity guard the resume path
// uses before touching a live *juicefsVolumeMount entry from a read/replay
// call. It mirrors the identity check detachJuiceFSVolume performs on its
// own request; quota fields are deliberately excluded for the same
// online-resize reason juicefsAttachmentIdentityMatches documents.
func juicefsMountMatchesDetachRequest(m *juicefsVolumeMount, p juicefsDetachRequest) bool {
	if m == nil {
		return false
	}
	meta := m.meta
	return meta.AttachmentID == p.AttachmentID && meta.VolumeID == p.VolumeID && meta.OrganizationID == p.OrganizationID &&
		meta.SandboxID == p.SandboxID && meta.MountPath == p.MountPath && meta.NamespaceFingerprint == p.NamespaceFingerprint &&
		meta.VolumeGeneration == p.VolumeGeneration && meta.AttachEpoch == p.AttachEpoch
}

// juicefsResumeInterruptedDetach re-runs the idempotent tail of a detach that
// already flushed the guest but left device/transport/export cleanup
// uncertain. The durable evidence gating it is a persisted replay_required
// recovery state under the SAME attachment identity being reconstructed --
// exactly what detachJuiceFSVolume leaves behind when juicefsRemoveStaleCHDevice,
// juicefsStopVirtiofsd or juicefsRemoveAttachmentBase fails after the guest
// has already been unmounted and flushed. Without this, that interrupted
// detach could only ever be answered "started" until the manual-recovery
// grace period promoted it to manual_required -- permanently, since nothing
// else ever retries the mutation.
//
// This is the one place juicefsReconstructStartedOperation performs a side
// effect instead of only proving one. It is safe to do here because every
// step it calls -- juicefsRemoveStaleCHDevice, juicefsStopVirtiofsd,
// juicefsRemoveAttachmentBase, juicefsFinalizeDetachedAttachment -- is
// independently identity-checked and idempotent: detachJuiceFSVolume itself
// runs the exact same sequence on a first attempt, so replaying it under the
// same operation id can only converge to the same durable outcome a fresh
// detach would have produced, never diverge from it.
func juicefsResumeInterruptedDetach(p juicefsDetachRequest) error {
	unlock := juicefsAttachmentLock(p.AttachmentID)
	defer unlock()
	v, ok := juicefsVolumes.Load(p.AttachmentID)
	var m *juicefsVolumeMount
	if ok {
		m = v.(*juicefsVolumeMount)
	}
	if m != nil && !juicefsMountMatchesDetachRequest(m, p) {
		return errors.New("JuiceFS detach reconstruction identity conflicts with active attachment")
	}
	state, err := readJuiceFSAttachmentState(p.AttachmentID)
	if os.IsNotExist(err) && m == nil {
		// The previous attempt may have removed local state and then failed
		// to retract the shared marker. Re-run that final fence too.
		return juicefsFinalizeDetachedAttachment(p)
	}
	if err != nil || !juicefsDetachStateMatchesRequest(state, p) {
		// No durable evidence the risky tail was ever entered for this exact
		// identity. Never touch a live/active attachment from a read path.
		return nil
	}
	if state.RecoveryState != "replay_required" {
		// A crash can happen before the first unmount or before persisting
		// replay_required. Only the exact durable started operation authorizes
		// finishing that transition from an otherwise active attachment.
		var receipt juicefsOperationReceipt
		if p.OperationID == "" || readJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), &receipt) != nil || receipt.OperationID != p.OperationID || (receipt.State != "started" && receipt.State != "manual_required") || (receipt.CommandOp != "volume.juicefs_detach" && receipt.CommandOp != "volume.juicefs_quiesce") || receipt.AttachmentID != p.AttachmentID || receipt.AttachEpoch != p.AttachEpoch || receipt.VolumeID != p.VolumeID || receipt.OrganizationID != p.OrganizationID || receipt.SandboxID != p.SandboxID || receipt.MountPath != p.MountPath || receipt.NamespaceFingerprint != p.NamespaceFingerprint || receipt.VolumeGeneration != p.VolumeGeneration {
			return nil
		}
		if state.RecoveryState != "active" && state.RecoveryState != "flush_uncertain" {
			return errors.New("JuiceFS attachment recovery is owned by another transition")
		}
	}
	if m == nil {
		// Agent restart loses the map, not the durable process identity.
		m = &juicefsVolumeMount{meta: state.Meta, export: filepath.Join(juicefsAttachmentRoot, p.AttachmentID, "export"), pid: state.VirtiofsPID, start: state.VirtiofsStart, scope: state.VirtiofsScope, generation: state.Generation, rootMountGeneration: state.RootMountGeneration}
	}
	if err := juicefsDetachTransportAbsent(p); err == nil {
		return juicefsFinalizeDetachedAttachment(p)
	}
	vmsMu.Lock()
	vm := vms[p.SandboxID]
	api := ""
	if vm != nil {
		api = vm.apiSock
	}
	vmsMu.Unlock()
	if api == "" {
		return juicefsDetachAfterGuestAbsence(m, p)
	}
	if _, err := juicefsDetachGuestUnmount(p.SandboxID, p.MountPath); err != nil {
		return err
	}
	if err := juicefsFlushExportForCleanup(m.export); err != nil {
		return juicefsPostEffectUncertain("detach reconstruction host flush", err)
	}
	m.mu.Lock()
	m.stopping = true
	m.mu.Unlock()
	if err := juicefsRemoveStaleCHDevice(api, p.AttachmentID); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return err
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return err
	}
	if err := juicefsRemoveAttachmentBase(filepath.Dir(m.export), m.export); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return err
	}
	return juicefsFinalizeDetachedAttachment(p)
}

func detachJuiceFSVolume(p juicefsDetachRequest) (string, error) {
	if err := p.validated(); err != nil {
		return "", err
	}
	unlock := juicefsAttachmentLock(p.AttachmentID)
	defer unlock()
	v, ok := juicefsVolumes.Load(p.AttachmentID)
	if !ok {
		state, err := readJuiceFSAttachmentState(p.AttachmentID)
		if os.IsNotExist(err) {
			if err := juicefsFinalizeDetachedAttachment(p); err != nil {
				return "", err
			}
			return p.VolumeID, nil
		}
		if err != nil || !juicefsDetachStateMatchesRequest(state, p) {
			return "", errors.New("JuiceFS detach identity conflicts with durable attachment")
		}
		v = &juicefsVolumeMount{meta: state.Meta, export: filepath.Join(juicefsAttachmentRoot, p.AttachmentID, "export"), pid: state.VirtiofsPID, start: state.VirtiofsStart, scope: state.VirtiofsScope, generation: state.Generation, rootMountGeneration: state.RootMountGeneration}
	}
	m := v.(*juicefsVolumeMount)
	if m.meta.AttachmentID != p.AttachmentID || m.meta.VolumeID != p.VolumeID || m.meta.OrganizationID != p.OrganizationID || m.meta.SandboxID != p.SandboxID || m.meta.MountPath != p.MountPath || m.meta.NamespaceFingerprint != p.NamespaceFingerprint || m.meta.VolumeGeneration != p.VolumeGeneration || m.meta.AttachEpoch != p.AttachEpoch {
		return "", errors.New("JuiceFS detach identity conflicts with active attachment")
	}
	if err := juicefsDetachTransportAbsent(p); err == nil {
		if err := juicefsFinalizeDetachedAttachment(p); err != nil {
			return "", juicefsPostEffectUncertain("attachment detach durable evidence", err)
		}
		return p.VolumeID, nil
	}
	vmsMu.Lock()
	vm := vms[p.SandboxID]
	var api string
	if vm != nil {
		api = vm.apiSock
	}
	vmsMu.Unlock()
	if api == "" {
		if err := juicefsDetachAfterGuestAbsence(m, p); err != nil {
			return "", juicefsPostEffectUncertain("attachment detach after guest exit", err)
		}
		return p.VolumeID, nil
	}
	_, err := juicefsDetachGuestUnmount(p.SandboxID, p.MountPath)
	if err != nil {
		return "", errors.New("JuiceFS guest flush/unmount failed; attachment preserved")
	}
	// A guest sync/unmount alone is insufficient for a JuiceFS client. Flush
	// the host's pinned bind export before the device/daemon is removed. A
	// failed or ambiguous sync preserves the durable attachment for recovery.
	if err := juicefsFlushExportForCleanup(m.export); err != nil {
		juicefsMarkRecovery(m, "flush_uncertain", err)
		return "", juicefsPostEffectUncertain("attachment detach host flush", err)
	}
	m.mu.Lock()
	m.stopping = true
	m.mu.Unlock()
	if err := juicefsRemoveStaleCHDevice(api, p.AttachmentID); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return "", juicefsPostEffectUncertain("attachment detach device removal", err)
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return "", juicefsPostEffectUncertain("attachment detach transport stop", err)
	}
	if err := juicefsRemoveAttachmentBase(filepath.Dir(m.export), m.export); err != nil {
		juicefsMarkRecovery(m, "replay_required", err)
		return "", juicefsPostEffectUncertain("attachment detach export cleanup", err)
	}
	if err := juicefsFinalizeDetachedAttachment(p); err != nil {
		return "", juicefsPostEffectUncertain("attachment detach durable evidence", err)
	}
	return m.meta.VolumeID, nil
}

// Called only after Cloud Hypervisor has been proven dead. Keep the
// credential-free attachment intent so the normal start reconciliation can
// reattach it, but remove its per-attachment export and daemon now; no stale
// bind mount may survive a sandbox stop/start cycle.
func deactivateJuiceFSVolumesForSandboxAfterGuestDeath(sandboxID string) {
	juicefsVolumes.Range(func(_, value any) bool {
		m := value.(*juicefsVolumeMount)
		if m.meta.SandboxID != sandboxID {
			return true
		}
		unlock := juicefsAttachmentLock(m.meta.AttachmentID)
		// An unclean guest cannot provide its own close/sync proof. Flush the
		// host-pinned JuiceFS export before stopping its transport; otherwise a
		// failed client write could be hidden by teardown and replayed as clean.
		err := juicefsSyncFS(m.export)
		if err != nil {
			juicefsMarkRecovery(m, "flush_uncertain", err)
			log.Printf("[host-agent] JuiceFS stop recovery retains attachment %s after host export flush uncertainty", m.meta.AttachmentID)
			unlock()
			return true
		}
		err = juicefsStopVirtiofsd(m)
		if err == nil {
			err = unmountJuiceFSExport(m.export)
		}
		if err != nil {
			juicefsMarkRecovery(m, "replay_required", err)
			log.Printf("[host-agent] JuiceFS stop recovery retains attachment %s after export cleanup failure", m.meta.AttachmentID)
		} else {
			juicefsVolumes.Delete(m.meta.AttachmentID)
			_ = os.Remove(m.socket)
		}
		unlock()
		return true
	})
}

type juicefsSandboxAttachmentState struct {
	attachmentID string
	state        juicefsAttachmentState
}

// juicefsAttachmentStateMentionsSandbox extracts only the ownership fields from
// a structurally damaged record. It lets a matching sandbox fail closed without
// making an unrelated sandbox pay for damage outside its attachment inventory.
func juicefsAttachmentStateMentionsSandbox(attachmentID, sandboxID string) (bool, error) {
	var envelope struct {
		Meta struct {
			SandboxID string `json:"sandboxId"`
		} `json:"meta"`
		SandboxID string `json:"sandboxId"`
	}
	if err := readJuiceFSJSON(juicefsAttachmentStatePath(attachmentID), &envelope); err != nil {
		return false, err
	}
	if envelope.Meta.SandboxID != "" && envelope.SandboxID != "" && envelope.Meta.SandboxID != envelope.SandboxID {
		return envelope.Meta.SandboxID == sandboxID || envelope.SandboxID == sandboxID, errors.New("JuiceFS attachment state has conflicting sandbox identity")
	}
	return envelope.Meta.SandboxID == sandboxID || envelope.SandboxID == sandboxID, nil
}

func juicefsAttachmentStatesForSandbox(sandboxID string) ([]juicefsSandboxAttachmentState, error) {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	states := make([]juicefsSandboxAttachmentState, 0)
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		attachmentID := strings.TrimSuffix(entry.Name(), ".json")
		state, stateErr := readJuiceFSAttachmentState(attachmentID)
		if stateErr == nil && (state.Meta.AttachmentID != attachmentID || state.Meta.VolumeID == "" || state.Meta.OrganizationID == "" || state.Meta.SandboxID == "") {
			stateErr = errors.New("JuiceFS attachment state lacks recovery identity")
		}
		if stateErr != nil {
			// Corrupt durable attachment state always retracts the global JuiceFS
			// capability. It must not, however, turn every ordinary sandbox.start
			// into failed-start merely because this per-sandbox recovery pass cannot
			// attribute the record to that sandbox.
			juicefsRootMountState.Lock()
			juicefsRootMountState.fenced = true
			juicefsRootMountState.Unlock()
			mentionsSandbox, _ := juicefsAttachmentStateMentionsSandbox(attachmentID, sandboxID)
			if mentionsSandbox {
				return nil, errors.New("JuiceFS attachment state is unreadable")
			}
			continue
		}
		if state.Meta.SandboxID == sandboxID {
			states = append(states, juicefsSandboxAttachmentState{attachmentID: attachmentID, state: state})
		}
	}
	return states, nil
}

// removeJuiceFSVolumeMetadataForSandbox is the sandbox.delete-only JuiceFS
// counterpart to removeSharedVolumeMetadataForSandbox: it forgets every
// attachment this sandbox ever held, including the cross-host RW fence.
//
// It must run ONLY on sandbox delete, never on stop/start.
// deactivateJuiceFSVolumesForSandboxAfterGuestDeath (the stop/guest-death
// path) deliberately keeps the attachment state file and RW marker so a
// restarted sandbox reattaches at the same epoch; calling this from that
// path would break every stop/start cycle. Delete has no restart to
// reattach for, so those records must go here instead -- without this, a
// deleted sandbox left behind an attachment directory, state file and RW
// marker with zero control-plane attachment rows, which permanently refused
// every future JuiceFS volume delete for it ("has active attachment"
// locally, "live read-write attachment on another host" everywhere else).
func removeJuiceFSVolumeMetadataForSandbox(sandboxID string) error {
	states, err := juicefsAttachmentStatesForSandbox(sandboxID)
	if err != nil {
		return err
	}
	var cleanupErr error
	for _, persisted := range states {
		state := persisted.state
		if err := removeJuiceFSAttachmentForSandboxDelete(state.Meta); err != nil {
			log.Printf("[host-agent] sandbox.delete %s: JuiceFS attachment %s cleanup pending: %v", sandboxID, state.Meta.AttachmentID, err)
			cleanupErr = fmt.Errorf("JuiceFS attachment %s cleanup pending: %w", state.Meta.AttachmentID, err)
		}
	}
	if cleanupErr != nil {
		return cleanupErr
	}
	return juicefsRecordDeletedSandboxCheckpointAbsence(sandboxID)
}

// removeJuiceFSAttachmentForSandboxDelete tears down exactly one attachment:
// stop virtiofsd (if a live in-memory mount is still tracked), remove the
// export/base via the same idempotent helper juicefsRemoveAttachmentBase
// uses on every other cleanup path, then retract the cross-host RW fence.
// Keep the durable identity until retraction succeeds: sandbox.delete retries
// discover their work from these records. Removing the record first loses the
// only retry identity if the metadata service is temporarily unavailable.
// Transport must be gone before retraction, but a JSON record cannot write data.
func removeJuiceFSAttachmentForSandboxDelete(meta juicefsAttachmentMeta) error {
	unlock := juicefsAttachmentLock(meta.AttachmentID)
	defer unlock()
	state, err := readJuiceFSAttachmentState(meta.AttachmentID)
	if err != nil || !juicefsAttachmentIdentityMatches(state.Meta, meta) {
		return errors.New("sandbox-delete attachment identity cannot be reproven")
	}
	export := filepath.Join(juicefsAttachmentRoot, meta.AttachmentID, "export")
	if err := juicefsFlushExportForCleanup(export); err != nil {
		if err := juicefsFlushGhostExportForSandboxDelete(meta, export, err); err != nil {
			return fmt.Errorf("host export flush: %w", err)
		}
	}
	if v, ok := juicefsVolumes.Load(meta.AttachmentID); ok {
		if m, ok := v.(*juicefsVolumeMount); ok {
			if !juicefsAttachmentIdentityMatches(m.meta, meta) {
				return errors.New("sandbox-delete attachment identity conflicts with live transport")
			}
			if err := juicefsStopVirtiofsd(m); err != nil {
				return fmt.Errorf("virtiofsd stop: %w", err)
			}
		} else {
			return errors.New("sandbox-delete attachment transport is invalid")
		}
	} else {
		if err := stopRecordedSharedVolumeProcess(state.VirtiofsPID, state.VirtiofsStart, state.VirtiofsScope); err != nil {
			return fmt.Errorf("inherited virtiofsd stop: %w", err)
		}
	}
	if err := juicefsProveAttachmentScopeAbsent(meta.AttachmentID); err != nil {
		return err
	}
	if err := juicefsRemoveAttachmentBase(filepath.Dir(export), export); err != nil {
		return fmt.Errorf("export/base removal: %w", err)
	}
	if err := juicefsRecordDeletedAttachmentCheckpointAbsence(meta); err != nil {
		return fmt.Errorf("checkpoint deleted-guest evidence: %w", err)
	}
	juicefsVolumes.Delete(meta.AttachmentID)
	if err := juicefsDetachRemoveMarker(juicefsDetachRequestForMeta(meta)); err != nil {
		return fmt.Errorf("fence retraction: %w", err)
	}
	if err := juicefsRemoveAttachmentState(meta.AttachmentID); err != nil {
		return fmt.Errorf("state removal: %w", err)
	}
	return nil
}

// A started detach owns the attachment's next transition across agent restart.
// Generic adoption must not remount it before same-operation status recovery.
func juicefsAttachmentHasStartedDetach(state juicefsAttachmentState) (bool, error) {
	entries, err := os.ReadDir(juicefsOperationStateRoot)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		var r juicefsOperationReceipt
		if readJuiceFSJSON(filepath.Join(juicefsOperationStateRoot, entry.Name()), &r) != nil {
			continue
		}
		if (r.State != "started" && r.State != "manual_required") || (r.CommandOp != "volume.juicefs_detach" && r.CommandOp != "volume.juicefs_quiesce") {
			continue
		}
		p := juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: r.VolumeID, OrganizationID: r.OrganizationID, NamespaceFingerprint: r.NamespaceFingerprint, VolumeGeneration: r.VolumeGeneration}, AttachmentID: r.AttachmentID, SandboxID: r.SandboxID, MountPath: r.MountPath, AttachEpoch: r.AttachEpoch}
		if juicefsDetachStateMatchesRequest(state, p) {
			return true, nil
		}
	}
	return false, nil
}

// recoverJuiceFSVolumesForSandbox is used both after host-agent adoption of a
// running Cloud Hypervisor and after a normal sandbox start. It tears down any
// exact persisted transport identity before rebuilding it; replay never guesses
// whether an old vhost-user device is still attached.
func recoverJuiceFSVolumesForSandbox(sandboxID string) error {
	// NOTHING TO RECOVER COMES FIRST, AND THE CARRIER CHECK COMES SECOND.
	//
	// This runs after EVERY sandbox.start (main.go), and juicefsConfigFromEnv
	// refuses on any host where PT_JUICEFS_ENVIRONMENT != "development" — which
	// is every host that has not opted into JuiceFS. Asking for the carrier
	// before asking whether there is any work therefore failed every start on
	// every non-JuiceFS host, for sandboxes with no volumes of any kind:
	//
	//   [failed_start] JuiceFS volume recovery: JuiceFS attachment recovery
	//   carrier is unavailable
	//
	// Measured on the dev fleet 2026-09-02 16:26-16:31: a freshly created
	// sandbox with zero attachments ran, stopped, and then could not start
	// again — plain stop→start, no archive, no volume. The caller
	// stopVMKeepDisk()s and publishes failed-start, so the box is left down and
	// the control plane raises a production Error for it.
	//
	// The ordering below is the whole fix. An unavailable carrier is a real
	// failure ONLY when there is persisted attachment state that needs it; with
	// nothing to replay there is nothing the carrier could have been asked for,
	// and reporting one is how a feature nobody enabled took down everyone's
	// resume path. The `os.IsNotExist → nil` arm already said as much; it simply
	// sat behind the gate that made it unreachable.
	states, err := juicefsAttachmentStatesForSandbox(sandboxID)
	if err != nil {
		return err
	}
	// The root may contain valid or damaged state for other sandboxes. Neither
	// is work for this start, so neither is allowed to resurrect the carrier
	// requirement for a volume-free sandbox.
	if len(states) == 0 {
		return nil
	}
	c, configErr := juicefsConfigFromEnv()
	if configErr != nil {
		return errors.New("JuiceFS attachment recovery carrier is unavailable")
	}
	currentRootGeneration, generationErr := juicefsMountGenerationProbe(c)
	for _, persisted := range states {
		attachmentID, state := persisted.attachmentID, persisted.state
		pendingDetach, err := juicefsAttachmentHasStartedDetach(state)
		if err != nil {
			return errors.New("JuiceFS pending detach inventory is unavailable")
		}
		if pendingDetach {
			continue
		}
		// A durable checkpoint barrier is a distinct lifecycle.  Generic
		// attachment recovery below deliberately unmounts and rebuilds stale
		// transports, which is correct for normal attach replay but would expose
		// the guest's underlying directory while a checkpoint writer is frozen.
		// Read it before taking *any* generic cleanup action.
		barrier, barrierErr := readJuiceFSCheckpointQuiesceState(attachmentID)
		barrierActive := barrierErr == nil && !juicefsCheckpointTerminal(barrier)
		if barrierErr != nil && !os.IsNotExist(barrierErr) {
			_ = writeJuiceFSAttachmentRecoveryState(state, "checkpoint_manual_required")
			juicefsRootMountState.Lock()
			juicefsRootMountState.fenced = true
			juicefsRootMountState.Unlock()
			return errors.New("JuiceFS checkpoint barrier state is unreadable")
		}
		if barrierActive && !juicefsCheckpointRecoverablePhase(barrier) {
			_ = writeJuiceFSAttachmentRecoveryState(state, "checkpoint_manual_required")
			juicefsRootMountState.Lock()
			juicefsRootMountState.fenced = true
			juicefsRootMountState.Unlock()
			return errors.New("JuiceFS checkpoint barrier is incomplete and requires manual recovery")
		}
		// A persisted export from a different (or legacy-unknown) FUSE
		// superblock must never be reattached RW merely because the new root
		// mount is healthy. Persist a CP-visible quota-repair fence before any
		// transport cleanup, then leave desired state for exact quiesce/repair
		// and a later CP-owned attach replay.
		generationChanged := generationErr != nil || state.RootMountGeneration == "" || state.RootMountGeneration != currentRootGeneration
		fenceRW := state.Meta.Mode == "rw" && generationChanged
		incidentID := ""
		if generationChanged {
			incidentID = juicefsRecoveryIncidentForRoot(state.RootMountGeneration)
		}
		if fenceRW {
			// The startup scanner normally persisted this already. Repeating the
			// exact incident is idempotent and protects direct sandbox recovery
			// calls that race agent initialization.
			if err := juicefsMarkQuotaRepairRequiredForIncident(state.Meta, incidentID, state.RootMountGeneration); err != nil {
				return errors.New("JuiceFS quota-recovery fence could not be persisted")
			}
			if generationErr == nil {
				if err := juicefsSetQuotaRecoveryRootGeneration(incidentID, currentRootGeneration); err != nil {
					return errors.New("JuiceFS quota-recovery generation evidence could not be persisted")
				}
			}
			juicefsRootMountState.Lock()
			juicefsRootMountState.fenced = true
			juicefsRootMountState.Unlock()
		}
		unlock := juicefsAttachmentLock(attachmentID)
		if _, active := juicefsVolumes.Load(attachmentID); active {
			unlock()
			continue
		}
		vmsMu.Lock()
		vm := vms[sandboxID]
		api := ""
		jail := ""
		vmEpoch := uint64(0)
		if vm != nil {
			api = vm.apiSock
			jail = vm.jailDir
			vmEpoch = vm.epoch
		}
		vmsMu.Unlock()
		if api == "" || !waitForGuestReady(sandboxID, 10*time.Second) {
			unlock()
			return errors.New("JuiceFS desired attachment guest is unavailable for recovery")
		}
		if barrierActive {
			if generationChanged {
				_ = writeJuiceFSAttachmentRecoveryState(state, "checkpoint_manual_required")
				unlock()
				return errors.New("JuiceFS checkpoint barrier crossed a root mount generation and requires manual recovery")
			}
			if err := juicefsAdoptCheckpointQuiescedAttachment(state, barrier, api, jail, vmEpoch); err != nil {
				_ = writeJuiceFSAttachmentRecoveryState(state, "checkpoint_manual_required")
				juicefsRootMountState.Lock()
				juicefsRootMountState.fenced = true
				juicefsRootMountState.Unlock()
				unlock()
				return errors.New("JuiceFS checkpoint barrier cannot be safely rehydrated")
			}
			unlock()
			continue
		}
		// A timeout/failed guest unmount means a stale transport could still
		// issue I/O. Preserve the state and fence the sandbox start instead of
		// attaching a second device with the same tag.
		if !generationChanged && juicefsRuntimeCheckpointAdmission("") != nil {
			unlock()
			return errors.New("JuiceFS runtime checkpoint holds transport recovery")
		}
		// The FIRST exec into a just-restored guest — see
		// juicefsUnmountGuestForReplay for why waitForGuestReady returning true
		// is not a sufficient precondition for it.
		_, guestErr := juicefsUnmountGuestForReplay(sandboxID, state.Meta.MountPath, juicefsGuestTransportBackendDead(state))
		if guestErr != nil {
			unlock()
			// Wrap rather than flatten. The pause side already degrades an
			// indeterminate verdict to a disk-only stop (see pause.go); the start
			// side kept the retry but dropped the sentinel here, so its caller
			// could not tell "the guest refused" from "the guest never answered"
			// and kept the memory image either way. A guest bound to a dead
			// virtio-fs device never answers, so every later /start restores the
			// same image, asks the same question, gets the same silence -- the
			// box is permanently unstartable, which was the original P1.
			return fmt.Errorf("JuiceFS desired attachment guest cleanup is uncertain: %w", guestErr)
		}
		if err := juicefsRemoveStaleCHDevice(api, attachmentID); err != nil {
			unlock()
			return errors.New("JuiceFS desired attachment device cleanup is uncertain")
		}
		if err := stopRecordedSharedVolumeProcess(state.VirtiofsPID, state.VirtiofsStart, state.VirtiofsScope); err != nil {
			unlock()
			return errors.New("JuiceFS desired attachment daemon cleanup is uncertain")
		}
		export := filepath.Join(juicefsAttachmentRoot, attachmentID, "export")
		if _, _, mounted, mountErr := sharedVolumeMountState(export); mountErr != nil || (mounted && unmountJuiceFSExport(export) != nil) {
			unlock()
			return errors.New("JuiceFS desired attachment export cleanup is uncertain")
		}
		if generationChanged {
			recoveryState := "root_mount_recovering"
			if state.Meta.Mode == "rw" {
				recoveryState = "quota_repair_required"
			}
			if err := writeJuiceFSAttachmentRecoveryState(state, recoveryState); err != nil {
				if state.Meta.Mode == "ro" {
					unlock()
					return errors.New("JuiceFS root recovery attachment state could not be persisted")
				}
				unlock()
				return errors.New("JuiceFS quota-recovery state could not be persisted")
			}
			if state.Meta.Mode == "ro" {
				if err := juicefsWriteRootTransportRecovery(state.Meta, incidentID, state.RootMountGeneration, currentRootGeneration); err != nil {
					unlock()
					return errors.New("JuiceFS root transport recovery could not be persisted")
				}
			}
			unlock()
			if state.Meta.Mode == "rw" {
				return errors.New("JuiceFS RW attachment is fenced pending strict quota repair")
			}
			return errors.New("JuiceFS RO attachment is fenced pending exact transport reconciliation")
		}
		unlock()
		if _, err := attachJuiceFSVolume(state.Meta); err != nil {
			return fmt.Errorf("JuiceFS desired attachment replay failed: %w", err)
		}
	}
	return nil
}

// juicefsAttachmentStateReports is what the host tells the control plane about
// this sandbox's JuiceFS attachments when a start completes.
//
// IT EXISTS BECAUSE FAILING CLOSED WAS IMPOSSIBLE BY CONSTRUCTION. A plain
// sandbox.start does no control-plane attachment work at all for this driver --
// the host replays on its own and reports only the sandbox state -- so the row
// stayed `attached` no matter what happened to the transport. The one way an
// attachment ever reached `failed` also stamped detached_at, which drops it out
// of the sandbox manifest entirely, so `failed` was invisible as well.
//
// `failed` with detached_at LEFT NULL is the state this adds: failed in place,
// still occupying its mount path, still in the manifest, still blocking another
// volume from being attached there, and readable by the tenant with an error
// that names what happened. It is cleared the same way it is set -- by the next
// start that publishes the attachment successfully.
func juicefsAttachmentStateReports(sandboxID string, onlyFailed bool) []map[string]any {
	states, err := juicefsAttachmentStatesForSandbox(sandboxID)
	if err != nil || len(states) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(states))
	for _, entry := range states {
		meta := entry.state.Meta
		if meta.AttachmentID == "" || meta.AttachEpoch < 1 {
			continue
		}
		if entry.state.RecoveryState != "transport_poisoned" {
			if onlyFailed {
				continue
			}
			out = append(out, map[string]any{
				"attachmentId": meta.AttachmentID,
				"attachEpoch":  meta.AttachEpoch,
				"state":        "attached",
			})
			continue
		}
		detail := strings.TrimSpace(entry.state.RecoveryError)
		if detail == "" {
			detail = errJuiceFSTransportPoisoned.Error()
		}
		out = append(out, map[string]any{
			"attachmentId": meta.AttachmentID,
			"attachEpoch":  meta.AttachEpoch,
			"state":        "failed",
			"error": fmt.Sprintf("virtiofs_transport_poisoned: the volume at %s could not be republished into this guest — %s. "+
				"The sandbox's memory image has been discarded; start it again to cold-boot, or detach and re-attach the volume.",
				meta.MountPath, detail),
		})
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func recoverJuiceFSVolumes() {
	juicefsCleanupGitMergeScratch()
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		return
	}
	seen := map[string]bool{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		state, err := readJuiceFSAttachmentState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil || state.Meta.SandboxID == "" || seen[state.Meta.SandboxID] {
			continue
		}
		seen[state.Meta.SandboxID] = true
		if err := recoverJuiceFSVolumesForSandbox(state.Meta.SandboxID); err != nil {
			juicefsMetricCounters.recovery.Add(1)
			log.Printf("[host-agent] JuiceFS attachment replay held for sandbox %s: %v", state.Meta.SandboxID, err)
		}
	}
}

// The tenant-op sampler's wire shape.
//
// Entries carry ONLY what juicefsUsage already needs per volume. No mount path,
// no metadata coordinate, no object-store detail: the CP already knows every
// field here, so nothing new crosses the boundary in either direction.
type juicefsUsageBatchEntry struct {
	OperationID      string `json:"operationId"`
	VolumeID         string `json:"volumeId"`
	QuotaBytes       int64  `json:"quotaBytes"`
	InodeQuota       int64  `json:"inodeQuota"`
	VolumeGeneration string `json:"volumeGeneration"`
}

// THE GENERATION ARRIVES AS A JSON NUMBER, and this type carries it as a
// string, so it needs the same canonical decode every other JuiceFS request
// has had. `volumes.generation` is an integer column, so the control plane
// serialises `1`, not `"1"` -- and a plain struct rejects the WHOLE batch on
// it, before a single volume is measured.
//
// juicefsVolumeRequest has taken both spellings through juicefsCanonicalDecimal
// since it was written; this type simply did not, and the gap was invisible to
// tests that simulate the host's RESPONSE rather than its decode of the
// request. See TestTheBatchDecodesTheGenerationTheControlPlaneActuallySends.
func (e *juicefsUsageBatchEntry) UnmarshalJSON(data []byte) error {
	var raw struct {
		OperationID      string          `json:"operationId"`
		VolumeID         string          `json:"volumeId"`
		QuotaBytes       int64           `json:"quotaBytes"`
		InodeQuota       int64           `json:"inodeQuota"`
		VolumeGeneration json.RawMessage `json:"volumeGeneration"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	generation, err := juicefsCanonicalDecimal(raw.VolumeGeneration)
	if err != nil {
		return err
	}
	*e = juicefsUsageBatchEntry{
		OperationID: raw.OperationID, VolumeID: raw.VolumeID,
		QuotaBytes: raw.QuotaBytes, InodeQuota: raw.InodeQuota, VolumeGeneration: generation,
	}
	return nil
}

type juicefsUsageBatchRequest struct {
	BatchID              string                   `json:"batchId"`
	Version              int                      `json:"version"`
	OrganizationID       string                   `json:"organizationId"`
	NamespaceFingerprint string                   `json:"namespaceFingerprint"`
	Entries              []juicefsUsageBatchEntry `json:"entries"`
}

// juicefsUsageBatchMaxEntries bounds one command.
//
// Each sample runs three `juicefs` processes (quota check, quota get, summary),
// so 32 entries is ~96 s at a typical 3 s each. The deadline below covers a 6x
// slowdown on that, and the whole command still returns inside the 900 s
// visibility timeout its policy gives it, with room for the last entry.
const juicefsUsageBatchMaxEntries = 32

// The host stops STARTING entries at this point and reports the rest as
// skipped. A partial result is a complete, honest completion; running past the
// visibility timeout would let the CP reap a command that is still working.
const juicefsUsageBatchDeadline = 600 * time.Second

// Reserve enough for the slowest single sample (quota check + quota get +
// summary at their 45/45/60 s timeouts) so the deadline is never crossed
// mid-entry.
const juicefsUsageBatchEntryReserve = 150 * time.Second

// Verdicts are a fixed vocabulary, never prose: the control plane branches on
// them, and an error string from this side is exactly how a path or a coordinate
// would leak into CP storage.
const (
	juicefsUsageBatchSampled          = "sampled"
	juicefsUsageBatchFailed           = "failed"
	juicefsUsageBatchSkipped          = "skipped"
	juicefsUsageBatchReasonUnhealthy  = "mount_unhealthy"
	juicefsUsageBatchReasonDeadline   = "deadline"
	juicefsUsageBatchReasonSampleFail = "sample_failed"
)

// juicefsUsageBatch samples many volumes under one command.
//
// Sampling was one command per volume, and the command queue is PER HOST, so a
// single tenant holding a few hundred volumes crowded deletes and attaches off
// its own host's queue -- measured at 141 usage commands in 3.3 minutes against
// 29 deletes, with public-API deletes crawling at 6/min. Bounding the rate
// fixed the crowding by making the sampling interval grow instead, which trades
// it for staleness: past about a thousand volumes a sample is hours old and is
// not evidence anyone should price from. One command covering many volumes is
// what breaks that trade.
//
// Entries run SERIALLY on purpose. The queue was never the real ceiling: each
// sample walks the volume's subtree in the metadata engine, so the cost is
// O(files) and parallelism here would simply move the crowding from the command
// queue into the metadata engine that every other JuiceFS operation shares.
//
// A per-entry failure is never the command's failure. The command fails only on
// something that makes the WHOLE batch meaningless -- an unparseable envelope,
// or a root mount that was already unhealthy before the first entry.
func juicefsUsageBatch(p juicefsUsageBatchRequest) (map[string]any, error) {
	if p.Version != juicefsUsageBatchWireVersion || len(p.Entries) == 0 || len(p.Entries) > juicefsUsageBatchMaxEntries {
		return nil, errors.New("invalid JuiceFS usage batch envelope")
	}
	ids := map[string]string{"organizationId": p.OrganizationID}
	seenVolume, seenOperation := map[string]bool{}, map[string]bool{}
	for i, entry := range p.Entries {
		if entry.OperationID == "" || entry.VolumeID == "" || seenVolume[entry.VolumeID] || seenOperation[entry.OperationID] {
			return nil, errors.New("invalid JuiceFS usage batch envelope")
		}
		seenVolume[entry.VolumeID], seenOperation[entry.OperationID] = true, true
		ids[fmt.Sprintf("volumeId%d", i)] = entry.VolumeID
	}
	if err := validateJuiceFSIDs(ids); err != nil {
		return nil, err
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return nil, err
	}
	// Before the first entry only. After that an unhealthy root is a per-entry
	// verdict, because the entries already sampled are real readings and
	// throwing them away would waste the walk that produced them.
	if err := juicefsReady(c, p.NamespaceFingerprint); err != nil {
		return nil, err
	}
	deadline := time.Now().Add(juicefsUsageBatchDeadline)
	results := make([]map[string]any, 0, len(p.Entries))
	stop := ""
	for _, entry := range p.Entries {
		verdict := map[string]any{"operationId": entry.OperationID, "volumeId": entry.VolumeID}
		switch {
		case stop != "":
			verdict["status"], verdict["reason"] = juicefsUsageBatchSkipped, stop
		case time.Now().Add(juicefsUsageBatchEntryReserve).After(deadline):
			stop = juicefsUsageBatchReasonDeadline
			verdict["status"], verdict["reason"] = juicefsUsageBatchSkipped, stop
		case !juicefsRuntimeHealthy(c):
			// Everything after this one is skipped for the same reason: the
			// root went away mid-batch and asking again per entry would just
			// spend the deadline discovering that N more times.
			stop = juicefsUsageBatchReasonUnhealthy
			verdict["status"], verdict["reason"] = juicefsUsageBatchSkipped, stop
		default:
			sample, sampleErr := juicefsUsage(juicefsVolumeRequest{
				VolumeID: entry.VolumeID, OrganizationID: p.OrganizationID,
				NamespaceFingerprint: p.NamespaceFingerprint, OperationID: entry.OperationID,
				QuotaBytes: entry.QuotaBytes, InodeQuota: entry.InodeQuota,
				VolumeGeneration: entry.VolumeGeneration,
			})
			if sampleErr != nil {
				// The cause goes to the root journal, never to the CP.
				log.Printf("[juicefs] usage batch %s: volume sample failed on this host: %v", p.BatchID, sampleErr)
				verdict["status"], verdict["reason"] = juicefsUsageBatchFailed, juicefsUsageBatchReasonSampleFail
				break
			}
			verdict["status"] = juicefsUsageBatchSampled
			verdict["volumeGeneration"] = entry.VolumeGeneration
			for _, field := range []string{"logicalBytes", "inodes", "quotaBytes", "inodeQuota"} {
				verdict[field] = sample[field]
			}
			// The CP validates this against the command's own window, so a
			// stale or invented reading cannot be passed off as fresh.
			verdict["sampledAtUnixMs"] = time.Now().UnixMilli()
		}
		results = append(results, verdict)
	}
	return map[string]any{
		"batchId": p.BatchID, "version": juicefsUsageBatchWireVersion,
		"organizationId": p.OrganizationID, "entries": results,
	}, nil
}

func juicefsUsage(p juicefsVolumeRequest) (map[string]any, error) {
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return nil, err
	}
	if _, err = hydrateJuiceFSVolumeForRequest(c, p, true); err != nil {
		return nil, err
	}
	row, err := juicefsSummaryRow(c, juicefsLiveDir(c, p.OrganizationID, p.VolumeID))
	if err != nil {
		return nil, err
	}
	logicalBytes, inodes, err := juicefsSummaryLogicalUsage(row)
	if err != nil {
		return nil, err
	}
	quota, err := juicefsQuotaObservationFor(c, p.OrganizationID, p.VolumeID)
	if err != nil {
		return nil, err
	}
	return map[string]any{"volumeId": p.VolumeID, "organizationId": p.OrganizationID, "volumeGeneration": p.VolumeGeneration, "logicalBytes": logicalBytes, "inodes": inodes, "quotaBytes": quota.QuotaBytes, "inodeQuota": quota.InodeQuota}, nil
}

func juicefsVolumeHasRW(volumeID string) bool {
	yes := false
	juicefsVolumes.Range(func(_, v any) bool {
		if v.(*juicefsVolumeMount).meta.VolumeID == volumeID && v.(*juicefsVolumeMount).meta.Mode == "rw" {
			yes = true
			return false
		}
		return true
	})
	return yes
}
func juicefsVolumeHasAttachment(volumeID string) bool {
	yes := false
	juicefsVolumes.Range(func(_, v any) bool {
		if v.(*juicefsVolumeMount).meta.VolumeID == volumeID {
			yes = true
			return false
		}
		return true
	})
	return yes
}
func juicefsVolumeHasPersistedAttachment(volumeID string) bool {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		return !os.IsNotExist(err) // uncertainty fails deletion closed
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		// State files gained a wrapper for transport/replay evidence. Parse it
		// through the compatibility reader: treating a wrapper as bare metadata
		// would leave VolumeID empty and could delete a dormant desired RW mount.
		state, err := readJuiceFSAttachmentState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil || state.Meta.VolumeID == volumeID {
			return true
		}
	}
	return false
}

func juicefsVolumeHasPersistedRW(volumeID string) bool {
	entries, err := os.ReadDir(juicefsAttachmentRoot)
	if err != nil {
		return !os.IsNotExist(err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		state, err := readJuiceFSAttachmentState(strings.TrimSuffix(entry.Name(), ".json"))
		if err != nil || (state.Meta.VolumeID == volumeID && state.Meta.Mode == "rw") {
			return true
		}
	}
	return false
}

type juicefsSnapshotState struct {
	// Older deletion records pin the original operation and lease but predate
	// this additional generation fence. New deletion progress always sets it.
	DeleteVolumeGeneration                                                  string `json:"deleteVolumeGeneration,omitempty"`
	VolumeID, OrganizationID, SnapshotID, OperationID, NamespaceFingerprint string
	CheckpointLeaseID                                                       string
	QuotaBytes, InodeQuota, SourceGeneration                                int64
	State                                                                   string
	LogicalBytes, Inodes                                                    int64
	UpdatedAt                                                               time.Time
}

// Restore evidence is kept beside the target volume's live generation, never
// in a guest export. It makes a clone/publish retry deterministic after a
// command response or host-agent dies between the two atomic renames.
type juicefsRestoreState struct {
	SourceVolumeID, TargetVolumeID, OrganizationID, SnapshotID, OperationID, CheckpointLeaseID, NamespaceFingerprint string
	TargetGeneration                                                                                                 int64
	State                                                                                                            string
	LogicalBytes, Inodes                                                                                             int64
	UpdatedAt                                                                                                        time.Time
}

func juicefsSnapshotStatePath(snapshotID string) string {
	return juicefsStatePath("/var/lib/platinum/juicefs/snapshots", snapshotID)
}

// Snapshot evidence lives beside, but outside, the immutable clone. Unlike the
// per-host cache this record is visible to every compatible JuiceFS client, so
// an arbitrary host can verify/replay a checkpoint without having run create
// or the original clone command. It is never exported to a sandbox.
func juicefsSnapshotEvidencePath(c juicefsConfig, orgID, volumeID, snapshotID string) string {
	return filepath.Join(filepath.Dir(juicefsVersionDir(c, orgID, volumeID, snapshotID)), ".platinum-snapshot-"+snapshotID+".json")
}

func juicefsRestoreEvidencePath(c juicefsConfig, orgID, targetVolumeID, snapshotID string) string {
	return filepath.Join(juicefsVolumeDir(c, orgID, targetVolumeID), ".platinum-restore-"+snapshotID+".json")
}

func juicefsRestoreStageDir(c juicefsConfig, orgID, targetVolumeID, snapshotID, operationID string) string {
	return filepath.Join(juicefsVolumeDir(c, orgID, targetVolumeID), ".restore-staging-"+snapshotID+"-"+operationID)
}

func juicefsRestorePriorLiveDir(c juicefsConfig, orgID, targetVolumeID, operationID string) string {
	return filepath.Join(juicefsVolumeDir(c, orgID, targetVolumeID), ".restore-prior-live-"+operationID)
}

func writeJuiceFSRestoreState(c juicefsConfig, state juicefsRestoreState) error {
	return writeJuiceFSJSON(juicefsRestoreEvidencePath(c, state.OrganizationID, state.TargetVolumeID, state.SnapshotID), state)
}

func readJuiceFSRestoreState(c juicefsConfig, orgID, targetVolumeID, snapshotID string) (juicefsRestoreState, error) {
	var state juicefsRestoreState
	if err := readJuiceFSJSON(juicefsRestoreEvidencePath(c, orgID, targetVolumeID, snapshotID), &state); err != nil {
		return juicefsRestoreState{}, err
	}
	return state, nil
}

// juicefsRmrSkipTrash is limited to host-derived stable-ID paths. JuiceFS
// Trash is a recovery tool, not confirmation that a tenant namespace/project
// quota has been cleaned up. Every caller proves absence after the bounded
// root-only command; a caller-supplied path never reaches this helper.
func juicefsRmrSkipTrash(c juicefsConfig, target string) error {
	if !filepath.IsAbs(target) || filepath.Clean(target) != target {
		return errors.New("JuiceFS cleanup target is invalid")
	}
	rel, err := filepath.Rel(c.MountRoot, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("JuiceFS cleanup target escapes mount root")
	}
	parts := strings.Split(rel, string(filepath.Separator))
	// Linux openat2 pins every component and passes the actual pinned object to
	// the root-only JuiceFS command via /proc/self/fd. A textual Lstat+rmr
	// sequence is vulnerable to a guest symlink swap between those steps.
	return juicefsRmrSkipTrashRelative(c, parts)
}

// juicefsQuotaRemovalOutputProven is deliberately separate from the command
// wrapper so callers with a stronger lifecycle invariant can unit-test the
// exact negative readback without needing a live metadata service. The command
// output itself is never returned: it can contain a canonical path.
func juicefsQuotaRemovalOutputProven(out []byte, canonicalPath, invariant string) error {
	if strings.Contains(string(out), canonicalPath) {
		return juicefsPostEffectUncertain("skip-trash quota readback", errors.New(invariant))
	}
	return nil
}

// juicefsQuotaPathRemovedWithInvariant proves a directory quota is gone.
// Once the path cannot resolve, query the complete metadata quota inventory:
// its inode-keyed records can outlive a pathname. An unrelated CLI failure or
// an unattributable orphan never becomes success through a missing path.
func juicefsQuotaPathRemovedWithInvariant(c juicefsConfig, canonicalPath, invariant string) error {
	if canonicalPath == "" || !strings.HasPrefix(canonicalPath, "/") || strings.Contains(canonicalPath, "\x00") {
		return errors.New("JuiceFS quota cleanup path is invalid")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	out, err := juicefsQuotaRemovalCommand(ctx, c, "quota", "get", c.MetaURL, "--path", canonicalPath)
	if err != nil {
		if juicefsCommandFailureIsNotFound(err) {
			return juicefsQuotaMetadataAbsence(c, canonicalPath)
		}
		return juicefsPostEffectUncertain("skip-trash quota readback", errors.New("JuiceFS quota cleanup cannot be verified"))
	}
	return juicefsQuotaRemovalOutputProven(out, canonicalPath, invariant)
}

func juicefsQuotaPathRemoved(c juicefsConfig, canonicalPath string) error {
	return juicefsQuotaPathRemovedWithInvariant(c, canonicalPath, "JuiceFS quota remains after skip-trash cleanup")
}

// juicefsDeleteQuotaPath issues the actual quota removal. It must run before
// the directory it targets is unlinked: like `quota get`, `quota delete`
// resolves the target directory first, so calling this after rmr can never
// succeed -- that ordering is exactly what made every skip-trash delete
// collapse to uncertain. Directory absence alone cannot prove metadata quota
// absence, so this is not redundant with the later removal/readback.
func juicefsDeleteQuotaPath(c juicefsConfig, canonicalPath string) error {
	if canonicalPath == "" || !strings.HasPrefix(canonicalPath, "/") || strings.Contains(canonicalPath, "\x00") {
		return errors.New("JuiceFS quota cleanup path is invalid")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	if _, err := juicefsCommand(ctx, c, "quota", "delete", c.MetaURL, "--path", canonicalPath); err != nil {
		return juicefsPostEffectUncertain("pre-rmr quota delete", err)
	}
	return nil
}

// juicefsVolumeQuotaRemoved is the delete fence for a volume's live quota. A
// successful rmr is not enough: it must be proven -- while the directory
// still resolves, before rmr runs -- that the quota was actually deleted,
// preserving CP fencing and the local state file for exact status recovery
// rather than claiming a released volume.
func juicefsVolumeQuotaRemoved(c juicefsConfig, organizationID, volumeID string) error {
	return juicefsQuotaPathRemovedWithInvariant(c, juicefsInternalPath(organizationID, volumeID), "JuiceFS quota remains after volume directory deletion")
}

// juicefsVolumeQuotaDelete clears a volume's live-directory quota. Callers
// must run this -- and juicefsVolumeQuotaRemoved to verify it -- before the
// volume directory is removed; see juicefsDeleteQuotaPath.
func juicefsVolumeQuotaDelete(c juicefsConfig, organizationID, volumeID string) error {
	return juicefsDeleteQuotaPath(c, juicefsInternalPath(organizationID, volumeID))
}

func writeJuiceFSSnapshotState(c juicefsConfig, state juicefsSnapshotState) error {
	if err := writeJuiceFSJSON(juicefsSnapshotEvidencePath(c, state.OrganizationID, state.VolumeID, state.SnapshotID), state); err != nil {
		return err
	}
	// This is recovery cache only. Canonical evidence was committed first, so a
	// local write failure results in a safe retry rather than a false success.
	return writeJuiceFSJSON(juicefsSnapshotStatePath(state.SnapshotID), state)
}

func readJuiceFSSnapshotState(c juicefsConfig, orgID, volumeID, snapshotID string) (juicefsSnapshotState, error) {
	var state juicefsSnapshotState
	if err := readJuiceFSJSON(juicefsSnapshotEvidencePath(c, orgID, volumeID, snapshotID), &state); err != nil {
		return juicefsSnapshotState{}, err
	}
	return state, nil
}

func snapshotJuiceFSVolume(p juicefsVolumeRequest, snapshotID string, sourceGeneration int64) error {
	if p.CheckpointProtocolVersion == 2 {
		return juicefsRuntimeCheckpointCloneSnapshot(juicefsSnapshotRequest{juicefsVolumeRequest: p, SnapshotID: snapshotID, SourceGeneration: sourceGeneration})
	}
	if p.CheckpointProtocolVersion != 0 {
		return errors.New("JuiceFS checkpoint protocol is unsupported")
	}
	if err := p.validated(true); err != nil {
		return err
	}
	if err := validateJuiceFSIDs(map[string]string{"snapshot_id": snapshotID}); err != nil {
		return err
	}
	if p.CheckpointLeaseID == "" || validateSharedID("checkpoint_lease_id", p.CheckpointLeaseID) != nil {
		return errors.New("JuiceFS checkpoint requires a valid exclusive checkpoint lease")
	}
	if p.VolumeGeneration != strconv.FormatInt(sourceGeneration, 10) {
		return errors.New("JuiceFS checkpoint source generation conflicts with CP volume evidence")
	}
	if !juicefsVolumeCheckpointRWAttachmentsQuiesced(p.VolumeID, p.CheckpointLeaseID) {
		return errors.New("JuiceFS checkpoint requires every RW attachment to be guest-frozen and host-read-only")
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return err
	}
	m, err := hydrateJuiceFSVolumeForRequest(c, p, true)
	if err != nil {
		return err
	}
	target := juicefsVersionDir(c, m.OrganizationID, p.VolumeID, snapshotID)
	if _, err := os.Lstat(target); err == nil {
		state, stateErr := readJuiceFSSnapshotState(c, p.OrganizationID, p.VolumeID, snapshotID)
		if stateErr == nil && state.VolumeID == p.VolumeID && state.OrganizationID == p.OrganizationID && state.SnapshotID == snapshotID && state.OperationID == p.OperationID && state.NamespaceFingerprint == p.NamespaceFingerprint && state.CheckpointLeaseID == p.CheckpointLeaseID && state.SourceGeneration == sourceGeneration {
			if state.State == "ready" {
				return nil
			}
			// A crash can occur after the atomic stage->target rename but before
			// the ready evidence fsync. The target is not itself sufficient: prove
			// its exact quota and strict logical summary against the pre-publish
			// state, then promote only this same operation/lease to ready.
			if state.State == "publishing" && state.LogicalBytes >= 0 && state.Inodes >= 0 {
				if _, verifyErr := verifyJuiceFSQuotaPath(c, juicefsVersionInternalPath(m.OrganizationID, p.VolumeID, snapshotID), p.QuotaBytes, p.InodeQuota); verifyErr != nil {
					return juicefsPostEffectUncertain("checkpoint published quota reconstruction", verifyErr)
				}
				row, summaryErr := juicefsSummaryRow(c, target)
				if summaryErr != nil || len(row) < 3 {
					return juicefsPostEffectUncertain("checkpoint published summary reconstruction", errors.New("JuiceFS checkpoint published summary is unavailable"))
				}
				logicalBytes, inodes, usageErr := juicefsSummaryLogicalUsage(row)
				if usageErr != nil || logicalBytes != state.LogicalBytes || inodes != state.Inodes {
					return juicefsPostEffectUncertain("checkpoint published summary reconstruction", errors.New("JuiceFS checkpoint published summary conflicts with durable state"))
				}
				state.State, state.UpdatedAt = "ready", time.Now().UTC()
				if writeErr := writeJuiceFSSnapshotState(c, state); writeErr != nil {
					return juicefsPostEffectUncertain("checkpoint publish durable evidence", writeErr)
				}
				return nil
			}
		}
		return errors.New("JuiceFS checkpoint final path exists without matching durable completion evidence")
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	stage := filepath.Join(filepath.Dir(target), ".staging-"+snapshotID+"-"+p.OperationID)
	state := juicefsSnapshotState{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, SnapshotID: snapshotID, OperationID: p.OperationID, NamespaceFingerprint: p.NamespaceFingerprint, CheckpointLeaseID: p.CheckpointLeaseID, QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota, SourceGeneration: sourceGeneration, State: "cloning", UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSSnapshotState(c, state); err != nil {
		return err
	}
	if err := juicefsRmrSkipTrash(c, stage); err != nil {
		return err
	} // derived exact operation staging path only; never defer to JuiceFS Trash
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	_, err = juicefsCommand(ctx, c, "clone", "-p", juicefsLiveDir(c, m.OrganizationID, p.VolumeID), stage)
	cancel()
	if err != nil {
		return err
	}
	// Versions are immutable, but they are still tenant-retained logical data
	// and must have an actual JuiceFS directory quota. The live quota remains
	// the guest-write boundary; this separate exact readback prevents an
	// unbounded hidden versions tree from bypassing snapshot admission/billing.
	stageInternal := juicefsVersionInternalPath(m.OrganizationID, p.VolumeID, filepath.Base(stage))
	ctx, cancel = context.WithTimeout(context.Background(), 45*time.Second)
	_, err = juicefsCommand(ctx, c, "quota", "set", c.MetaURL, "--path", stageInternal, "--capacity", strconv.FormatInt(p.QuotaBytes>>30, 10), "--inodes", strconv.FormatInt(p.InodeQuota, 10))
	cancel()
	if err != nil {
		return err
	}
	if _, err := verifyJuiceFSQuotaPath(c, stageInternal, p.QuotaBytes, p.InodeQuota); err != nil {
		return errors.New("JuiceFS checkpoint staging quota differs from CP evidence")
	}
	sourceSummary, err := juicefsSummaryRow(c, juicefsLiveDir(c, m.OrganizationID, p.VolumeID))
	if err != nil {
		return err
	}
	stageSummary, err := juicefsSummaryRow(c, stage)
	if err != nil {
		return err
	}
	if strings.Join(sourceSummary, "\x00") != strings.Join(stageSummary, "\x00") {
		return errors.New("JuiceFS checkpoint staging verification differs from source")
	}
	// Same convention as juicefsUsage: subtract the directory summary always
	// attributes to the target itself, so a checkpoint's reported logical
	// usage agrees with the live volume's.
	state.LogicalBytes, state.Inodes, err = juicefsSummaryLogicalUsage(sourceSummary)
	if err != nil {
		return errors.New("JuiceFS checkpoint source accounting is invalid")
	}
	state.State, state.UpdatedAt = "publishing", time.Now().UTC()
	if err := writeJuiceFSSnapshotState(c, state); err != nil {
		return err
	}
	if err := os.Rename(stage, target); err != nil {
		return err
	}
	if _, err := verifyJuiceFSQuotaPath(c, juicefsVersionInternalPath(m.OrganizationID, p.VolumeID, snapshotID), p.QuotaBytes, p.InodeQuota); err != nil {
		return errors.New("JuiceFS checkpoint published quota differs from CP evidence")
	}
	state.State, state.UpdatedAt = "ready", time.Now().UTC()
	return writeJuiceFSSnapshotState(c, state)
}

// juicefsSnapshotCompletionEvidence turns a staged clone into the small,
// account-safe result used by the control plane. It refuses a mere target
// directory: only the exact operation/lease/generation state written after the
// atomic publish and summary verification is evidence of a checkpoint.
func juicefsSnapshotCompletionEvidence(p juicefsSnapshotRequest, snapshotID string, sourceGeneration int64) (juicefsSnapshotState, error) {
	if p.CheckpointProtocolVersion == 2 {
		p.SnapshotID, p.SourceGeneration = snapshotID, sourceGeneration
		result, err := juicefsRuntimeCheckpointPublishedEvidence(p)
		if err != nil {
			return juicefsSnapshotState{}, err
		}
		logical, logicalOK := result["logicalBytes"].(int64)
		inodes, inodesOK := result["inodes"].(int64)
		if !logicalOK || !inodesOK {
			return juicefsSnapshotState{}, errors.New("JuiceFS runtime checkpoint publication accounting is invalid")
		}
		return juicefsSnapshotState{VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, SnapshotID: p.SnapshotID,
			OperationID: p.OperationID, NamespaceFingerprint: p.NamespaceFingerprint, CheckpointLeaseID: p.CheckpointLeaseID,
			QuotaBytes: p.QuotaBytes, InodeQuota: p.InodeQuota, SourceGeneration: p.SourceGeneration,
			LogicalBytes: logical, Inodes: inodes, State: "ready"}, nil
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return juicefsSnapshotState{}, err
	}
	state, err := readJuiceFSSnapshotState(c, p.OrganizationID, p.VolumeID, snapshotID)
	if err != nil {
		return juicefsSnapshotState{}, errors.New("JuiceFS checkpoint completion evidence is unavailable")
	}
	if state.State != "ready" || state.VolumeID != p.VolumeID || state.OrganizationID != p.OrganizationID || state.SnapshotID != snapshotID || state.OperationID != p.OperationID || state.NamespaceFingerprint != p.NamespaceFingerprint || state.CheckpointLeaseID != p.CheckpointLeaseID || state.SourceGeneration != sourceGeneration || state.LogicalBytes < 0 || state.Inodes < 0 {
		return juicefsSnapshotState{}, errors.New("JuiceFS checkpoint completion evidence conflicts with request")
	}
	return state, nil
}
func deleteJuiceFSSnapshot(p juicefsVolumeRequest, snapshotID string) error {
	return juicefsRunSnapshotDelete(p, snapshotID, false)
}
func juicefsSetAndVerifyLiveQuota(c juicefsConfig, organizationID, volumeID string, quotaBytes, inodeQuota int64) error {
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	if _, err := juicefsCommand(ctx, c, "quota", "set", c.MetaURL, "--path", juicefsInternalPath(organizationID, volumeID), "--capacity", strconv.FormatInt(quotaBytes>>30, 10), "--inodes", strconv.FormatInt(inodeQuota, 10)); err != nil {
		return juicefsPostEffectUncertain("restore live quota apply", err)
	}
	if _, err := verifyJuiceFSQuota(c, organizationID, volumeID, quotaBytes, inodeQuota); err != nil {
		return juicefsPostEffectUncertain("restore live quota readback", err)
	}
	return nil
}

func restoreJuiceFSVolume(source juicefsRestoreRequest) error {
	if err := source.juicefsVolumeRequest.validated(true); err != nil {
		return err
	}
	if err := validateJuiceFSIDs(map[string]string{"target_volume_id": source.TargetVolumeID, "snapshot_id": source.SnapshotID}); err != nil {
		return err
	}
	if source.CheckpointLeaseID == "" || validateSharedID("checkpoint_lease_id", source.CheckpointLeaseID) != nil {
		return errors.New("JuiceFS restore requires a valid exclusive checkpoint lease")
	}
	if source.TargetGeneration < 0 {
		return errors.New("JuiceFS restore target generation is invalid")
	}
	if source.TargetQuotaBytes < 1<<30 || source.TargetQuotaBytes%(1<<30) != 0 || source.TargetInodeQuota < 1 {
		return errors.New("JuiceFS restore target hard quota is invalid")
	}
	c, err := juicefsConfigFromEnv()
	if err != nil {
		return err
	}
	src, err := hydrateJuiceFSVolumeForRequest(c, source.juicefsVolumeRequest, true)
	if err != nil {
		return err
	}
	targetRequest := source.juicefsVolumeRequest
	targetRequest.VolumeID, targetRequest.VolumeGeneration = source.TargetVolumeID, strconv.FormatInt(source.TargetGeneration, 10)
	targetRequest.QuotaBytes, targetRequest.InodeQuota = source.TargetQuotaBytes, source.TargetInodeQuota
	dst, err := hydrateJuiceFSVolumeForRequest(c, targetRequest, true)
	if err != nil {
		return err
	}
	if src.OrganizationID != dst.OrganizationID || src.NamespaceFingerprint != dst.NamespaceFingerprint {
		return errors.New("JuiceFS restore crosses an unauthorized namespace")
	}
	snapshot, err := readJuiceFSSnapshotState(c, source.OrganizationID, source.VolumeID, source.SnapshotID)
	if err != nil || snapshot.VolumeID != source.VolumeID || snapshot.OrganizationID != source.OrganizationID || snapshot.NamespaceFingerprint != source.NamespaceFingerprint || snapshot.State != "ready" {
		return errors.New("JuiceFS restore snapshot evidence is not ready")
	}
	version := juicefsVersionDir(c, src.OrganizationID, source.VolumeID, source.SnapshotID)
	if _, err := os.Stat(version); err != nil {
		return errors.New("JuiceFS restore snapshot is unavailable")
	}
	sourceSummary, err := juicefsSummaryRow(c, version)
	if err != nil {
		return err
	}
	logicalBytes, parseErr := strconv.ParseInt(sourceSummary[0], 10, 64)
	dirs, dirsErr := strconv.ParseInt(sourceSummary[1], 10, 64)
	files, filesErr := strconv.ParseInt(sourceSummary[2], 10, 64)
	if parseErr != nil || dirsErr != nil || filesErr != nil || logicalBytes < 0 || dirs < 0 || files < 0 {
		return errors.New("JuiceFS restore source accounting is invalid")
	}
	identity := juicefsRestoreState{SourceVolumeID: source.VolumeID, TargetVolumeID: source.TargetVolumeID, OrganizationID: source.OrganizationID, SnapshotID: source.SnapshotID, OperationID: source.OperationID, CheckpointLeaseID: source.CheckpointLeaseID, NamespaceFingerprint: source.NamespaceFingerprint, TargetGeneration: source.TargetGeneration, LogicalBytes: logicalBytes, Inodes: dirs + files}
	if prior, readErr := readJuiceFSRestoreState(c, source.OrganizationID, source.TargetVolumeID, source.SnapshotID); readErr == nil {
		if prior.SourceVolumeID != identity.SourceVolumeID || prior.TargetVolumeID != identity.TargetVolumeID || prior.OrganizationID != identity.OrganizationID || prior.SnapshotID != identity.SnapshotID || prior.OperationID != identity.OperationID || prior.CheckpointLeaseID != identity.CheckpointLeaseID || prior.NamespaceFingerprint != identity.NamespaceFingerprint || prior.TargetGeneration != identity.TargetGeneration || prior.LogicalBytes != identity.LogicalBytes || prior.Inodes != identity.Inodes {
			return errors.New("JuiceFS restore evidence conflicts with request")
		}
		if prior.State == "ready" {
			targetSummary, summaryErr := juicefsSummaryRow(c, juicefsLiveDir(c, dst.OrganizationID, source.TargetVolumeID))
			if summaryErr != nil || strings.Join(sourceSummary, "\x00") != strings.Join(targetSummary, "\x00") {
				return errors.New("JuiceFS restored generation no longer verifies against checkpoint")
			}
			if _, quotaErr := verifyJuiceFSQuota(c, dst.OrganizationID, source.TargetVolumeID, source.TargetQuotaBytes, source.TargetInodeQuota); quotaErr != nil {
				return errors.New("JuiceFS restored replay quota differs from CP target evidence")
			}
			return nil
		}
		if prior.State != "cloning" && prior.State != "publishing" {
			return errors.New("JuiceFS restore evidence is not replayable")
		}
	} else if !os.IsNotExist(readErr) {
		return errors.New("JuiceFS restore evidence is unreadable")
	}

	stage := juicefsRestoreStageDir(c, dst.OrganizationID, source.TargetVolumeID, source.SnapshotID, source.OperationID)
	priorLive := juicefsRestorePriorLiveDir(c, dst.OrganizationID, source.TargetVolumeID, source.OperationID)
	target := juicefsLiveDir(c, dst.OrganizationID, source.TargetVolumeID)
	// A crash after `stage -> live` but before ready evidence leaves the exact
	// target already published and the old generation parked at priorLive. Do
	// not clone again or overwrite it: summary equality is the bounded
	// completion proof for this operation-scoped publishing state.
	publishingReplay := false
	if prior, readErr := readJuiceFSRestoreState(c, source.OrganizationID, source.TargetVolumeID, source.SnapshotID); readErr == nil && prior.State == "publishing" {
		publishingReplay = true
		if targetSummary, summaryErr := juicefsSummaryRow(c, target); summaryErr == nil && strings.Join(sourceSummary, "\x00") == strings.Join(targetSummary, "\x00") {
			if err := juicefsSetAndVerifyLiveQuota(c, dst.OrganizationID, source.TargetVolumeID, source.TargetQuotaBytes, source.TargetInodeQuota); err != nil {
				return err
			}
			state := identity
			state.State, state.UpdatedAt = "ready", time.Now().UTC()
			if err := writeJuiceFSRestoreState(c, state); err != nil {
				return juicefsPostEffectUncertain("restore ready evidence", err)
			}
			return nil
		}
	}
	state := identity
	state.State, state.UpdatedAt = "cloning", time.Now().UTC()
	if err := writeJuiceFSRestoreState(c, state); err != nil {
		return err
	}

	// JuiceFS clone requires a *new non-existent target*. Never clone over the
	// pre-created canonical live directory; doing so fails on CE 1.4.1 and a
	// blind RemoveAll would destroy the only target generation. An interrupted
	// clone reuses only its exact operation-scoped stage after summary proof.
	if _, stageErr := os.Lstat(stage); os.IsNotExist(stageErr) {
		ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
		_, cloneErr := juicefsCommand(ctx, c, "clone", "-p", version, stage)
		cancel()
		if cloneErr != nil {
			return juicefsPostEffectUncertain("restore clone", cloneErr)
		}
	} else if stageErr != nil {
		return errors.New("JuiceFS restore staging cannot be inspected")
	}
	stageSummary, err := juicefsSummaryRow(c, stage)
	if err != nil || strings.Join(sourceSummary, "\x00") != strings.Join(stageSummary, "\x00") {
		return juicefsPostEffectUncertain("restore staging readback", errors.New("JuiceFS restore staging does not verify against checkpoint"))
	}
	state.State, state.UpdatedAt = "publishing", time.Now().UTC()
	if err := writeJuiceFSRestoreState(c, state); err != nil {
		return err
	}
	if !publishingReplay {
		entries, readErr := os.ReadDir(target)
		if readErr != nil {
			return errors.New("JuiceFS restore target live generation cannot be inspected")
		}
		if len(entries) != 0 {
			// A restore/fork never overwrites the only live target copy. CP
			// creates a fresh target volume; a nonempty target needs a separate
			// explicitly controlled generation switch rather than hidden storage
			// outside its guest/billing quota.
			return errors.New("JuiceFS restore target live generation is not empty")
		}
	}

	// The target is a newly-created/forked volume, but preserve even an empty
	// prior live directory as a recoverable generation until explicit cleanup.
	// The two renames are atomic metadata operations inside the same JuiceFS
	// filesystem; if the second fails, restore the old generation when that can
	// be proven safe and otherwise leave durable publishing evidence for replay.
	if _, err := os.Lstat(priorLive); os.IsNotExist(err) {
		if err := os.Rename(target, priorLive); err != nil {
			return juicefsPostEffectUncertain("restore prior generation publish", err)
		}
	} else if err != nil {
		return errors.New("JuiceFS prior target generation cannot be inspected")
	}
	if err := os.Rename(stage, target); err != nil {
		if _, targetErr := os.Lstat(target); os.IsNotExist(targetErr) {
			_ = os.Rename(priorLive, target)
		}
		return juicefsPostEffectUncertain("restore live generation publish", err)
	}
	targetSummary, err := juicefsSummaryRow(c, target)
	if err != nil || strings.Join(sourceSummary, "\x00") != strings.Join(targetSummary, "\x00") {
		return juicefsPostEffectUncertain("restore published generation readback", errors.New("JuiceFS restored generation does not verify against checkpoint"))
	}
	if err := juicefsSetAndVerifyLiveQuota(c, dst.OrganizationID, source.TargetVolumeID, source.TargetQuotaBytes, source.TargetInodeQuota); err != nil {
		return err
	}
	state.State, state.UpdatedAt = "ready", time.Now().UTC()
	if err := writeJuiceFSRestoreState(c, state); err != nil {
		return juicefsPostEffectUncertain("restore ready evidence", err)
	}
	return nil
}
func deleteJuiceFSVolume(p juicefsVolumeRequest) error {
	return juicefsRunVolumeDelete(p, juicefsDeleteNew)
}

// quiesceJuiceFSVolumesForPause takes a sandbox's JuiceFS mounts out of the
// guest BEFORE Cloud Hypervisor snapshots it.
//
// THIS IS WHAT MADE stop→start OF A SANDBOX WITH A JUICEFS ATTACHMENT
// UNRECOVERABLE. Object-FUSE shared volumes have been quiesced at pause since
// the feature shipped (quiesceSharedVolumesForPause); JuiceFS attachments were
// not, so the memory image was captured with a LIVE virtio-fs mount whose
// daemon and device are gone by the time it is restored. Everything the resume
// path then hit follows from that one fact, and all of it was measured on
// hardware:
//
//   - the guest blocks in the kernel on the first operation that touches the
//     dead mount, so the first exec after restore never answers and reports the
//     unknown-status sentinel (exit=-1);
//   - Cloud Hypervisor brings the hot-plugged device's IDENTIFIER back without
//     its PCI device, so remove-device answers MissingPciDevice and add-fs
//     answers IdentifierNotUnique;
//   - even a lazy detach only moves the block into the kernel's deferred
//     teardown, which then wedges the guest's mount namespace and every later
//     mount/umount with it.
//
// Unmounting while the daemon is still serving is the one point where the guest
// can actually flush and the unmount can actually complete. The read-only
// placeholder goes over the path, exactly as an ordinary detach leaves it, so a
// restored guest cannot write onto its own root disk through a path it believes
// is shared. The persisted attachment state is untouched: start replay sees the
// placeholder, reads it as "not mounted", and rebuilds the transport.
//
// Failing the pause on a REFUSAL is deliberate and matches the object-FUSE
// twin: a snapshot taken over a mount umount(8) would not release is not a
// snapshot anybody should be asked to resume.
//
// A guest that produced no verdict at all is a different event and is NOT
// failed here. It is returned wrapped so pause.go can degrade to a disk-only
// stop; see the call site there for why that is the only answer that leaves the
// sandbox stoppable.
func quiesceJuiceFSVolumesForPause(sandboxID string, v *vmEntry) ([]juicefsSandboxAttachmentState, error) {
	if v == nil {
		return nil, nil
	}
	vmsMu.Lock()
	current := vms[sandboxID]
	stale := current != v || current.epoch != v.epoch
	vmsMu.Unlock()
	if stale {
		return nil, fmt.Errorf("JuiceFS pause quiesce lost sandbox %s ownership", sandboxID)
	}
	// Read the DURABLE attachment state, not the in-memory registry. The map is
	// empty after an agent restart until adoption repopulates it, and a stop
	// that lands in that window would otherwise quiesce nothing and snapshot a
	// live mount anyway — which is the exact failure this exists to prevent.
	// The persisted state is the same source sandbox-start replay reads.
	persisted, err := juicefsAttachmentStatesForSandbox(sandboxID)
	if err != nil {
		return nil, fmt.Errorf("JuiceFS pause quiesce inventory is unavailable: %w", err)
	}
	// Deepest path first, so a nested attachment is never orphaned under a
	// parent that was unmounted before it.
	sort.SliceStable(persisted, func(i, j int) bool {
		li, lj := strings.Count(persisted[i].state.Meta.MountPath, "/"), strings.Count(persisted[j].state.Meta.MountPath, "/")
		if li != lj {
			return li > lj
		}
		return persisted[i].state.Meta.MountPath > persisted[j].state.Meta.MountPath
	})
	// What this stop actually took out of the guest, so a failure can put it
	// back. Every entry reached is reported, including the one a failure stopped
	// on: by then its guest mount is gone, or its device is, or both, and a
	// rollback that skipped it would leave exactly the attachment the failure
	// touched most recently as a placeholder with no device behind it.
	//
	// It comes from the DURABLE records above, so the list is complete even in
	// the window after an agent restart where the in-memory registry is empty.
	touched := make([]juicefsSandboxAttachmentState, 0, len(persisted))
	for _, entry := range persisted {
		if entry.state.Meta.MountPath == "" {
			continue
		}
		// Retrying, and wrapped: the caller in pause.go classifies this error.
		// A guest that never produced a verdict is not the same event as a guest
		// that answered "I still hold it", and only the first one may degrade.
		if _, err := juicefsUnmountGuestForPause(sandboxID, entry.state.Meta.MountPath); err != nil {
			touched = append(touched, entry)
			return touched, fmt.Errorf("JuiceFS attachment %s pause quiesce: %w", entry.attachmentID, err)
		}
		if err := juicefsUnplugForPause(v, entry); err != nil {
			touched = append(touched, entry)
			return touched, err
		}
		touched = append(touched, entry)
	}
	return touched, nil
}

// juicefsUnplugForPause takes the attachment's virtio-fs device out of the LIVE
// guest and proves it gone, then kills the daemon behind it.
//
// This is the half the unmount never did, and it is where the wedge is actually
// fixed. Unmounting a virtio-fs filesystem does not remove the guest kernel's
// `struct virtio_fs` instance for the tag; only a PCI hot-unplug does. So the
// old quiesce wrote a memory image that still carried a fully initialised
// driver instance bound to a PCI slot, and every restore of that image gave the
// guest a binding whose device was gone. Removing the device here means the
// guest kernel runs virtio_fs_remove while the device is still alive and its
// queues are drained (the unmount above was strict), the eject is proven
// against Cloud Hypervisor's own device tree, and the image is captured with
// nothing for this attachment in it at all. On the next start, replay hot-plugs
// a device the guest has never seen and it enumerates it the ordinary way.
//
// ORDERING IS LOAD-BEARING, in both directions:
//
//   - `stopping` is set BEFORE remove-device. Ejecting the device disconnects
//     virtiofsd's client; the daemon can exit, and juicefsSuperviseVirtiofs
//     would then rebuild the transport -- re-adding the device seconds before
//     the snapshot. The supervisor takes the attachment lock we hold here, so
//     by the time it can look, the stop intent is already recorded and it exits.
//   - the daemon is killed AFTER the eject is proven. Cloud Hypervisor is still
//     connected to the backend socket until eject_device runs, and pulling the
//     backend out from under a live device is a different, unexercised CH path.
//
// If the removal cannot be proven the error carries errJuiceFSDeviceUnplugUnproven
// and pause.go stops disk-only. Never snapshot a VM that still advertises a
// ptsv-* node: process state is worth less than a mount that hangs for ever.
func juicefsUnplugForPause(v *vmEntry, entry juicefsSandboxAttachmentState) error {
	unlock := juicefsAttachmentLock(entry.attachmentID)
	defer unlock()
	var m *juicefsVolumeMount
	if raw, ok := juicefsVolumes.Load(entry.attachmentID); ok {
		m = raw.(*juicefsVolumeMount)
		m.mu.Lock()
		m.stopping = true
		m.quiescedForPause = true
		m.mu.Unlock()
	}
	if err := juicefsProveCHDeviceGoneForPause(v.apiSock, entry.attachmentID); err != nil {
		return fmt.Errorf("JuiceFS attachment %s pause unplug: %w", entry.attachmentID, err)
	}
	if m != nil {
		if err := juicefsStopVirtiofsd(m); err != nil {
			// The device is already out of the guest, so the image is clean
			// whatever happens to the daemon. A daemon that outlives its device
			// serves nobody; teardown reaps it, and a rollback rebuilds from the
			// durable record rather than from this process.
			log.Printf("[host-agent] JuiceFS attachment %s: virtio-fs device removed before the snapshot but its daemon did not stop: %v", entry.attachmentID, err)
		}
		return nil
	}
	// Adoption window: no in-memory mount, so stop the daemon by its recorded
	// process identity instead. Same reasoning, same non-fatal treatment.
	if err := stopRecordedSharedVolumeProcess(entry.state.VirtiofsPID, entry.state.VirtiofsStart, entry.state.VirtiofsScope); err != nil {
		log.Printf("[host-agent] JuiceFS attachment %s: virtio-fs device removed before the snapshot but its recorded daemon did not stop: %v", entry.attachmentID, err)
	}
	return nil
}

// reattachQuiescedJuiceFSVolumes rebuilds every attachment juicefsUnplugForPause
// took away, after a pause that did not complete and whose guest is running
// again.
//
// It does not try to resurrect the mount object it tore down. The in-memory
// entry is dropped and the sandbox's ordinary start-time replay is run instead,
// so the rebuild goes through exactly the code path a successful stop/start
// would have used -- fresh export bind, fresh daemon with its own supervisor,
// fresh device on a free identifier, fresh guest mount -- rather than through a
// second, thinner recovery path that only this branch would ever exercise. The
// durable attachment record was never touched, so replay has everything it
// needs.
// WHAT the quiesce touched comes from the quiesce itself, which reads the
// DURABLE attachment records -- never from the in-memory registry.
//
// Scanning `juicefsVolumes` for `quiescedForPause` looked equivalent and is not:
// that map is empty for the whole window after an agent restart, until adoption
// repopulates it. A stop landing in that window quiesces from durable state (so
// it really does unmount and unplug), finds nothing in the registry to drop, and
// returned here having restored nothing at all -- the running guest kept every
// shared volume as an empty read-only placeholder with its device gone. The
// registry is still cleared for the entries that DO exist, because replay skips
// any attachment it finds live there; it just no longer decides whether to run.
func reattachQuiescedJuiceFSVolumes(sandboxID string, v *vmEntry, touched []juicefsSandboxAttachmentState, phase string) error {
	if v == nil || len(touched) == 0 {
		return nil
	}
	vmsMu.Lock()
	current := vms[sandboxID]
	stale := current != v || current.epoch != v.epoch
	vmsMu.Unlock()
	if stale {
		// Another boot owns the sandbox, so its own start replay owns these
		// attachments; rebuilding into it would fight that.
		return fmt.Errorf("JuiceFS pause rollback lost sandbox %s ownership; start replay owns the attachments", sandboxID)
	}
	for _, entry := range touched {
		unlock := juicefsAttachmentLock(entry.attachmentID)
		if active, ok := juicefsVolumes.Load(entry.attachmentID); ok {
			if m, isMount := active.(*juicefsVolumeMount); isMount && m.meta.SandboxID == sandboxID {
				juicefsVolumes.Delete(entry.attachmentID)
			}
		}
		unlock()
	}
	log.Printf("[host-agent] sandbox %s: %s; replaying %d quiesced JuiceFS attachment(s)", sandboxID, phase, len(touched))
	if err := recoverJuiceFSVolumesForSandbox(sandboxID); err != nil {
		return fmt.Errorf("JuiceFS pause rollback left %d attachment(s) degraded: %w", len(touched), err)
	}
	return nil
}

func juicefsSortedKeys(set map[string]bool) []string {
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
