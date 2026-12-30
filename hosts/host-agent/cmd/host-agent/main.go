// Platinum host agent.
// Registers with control plane, polls for commands, manages local Cloud Hypervisor VMs.
//
// Architecture (BUILD.md §2.5, §10):
//   control plane → DB host_commands queue → this agent polls → CH HTTP API → microVM
//                                                            → vsock → in-VM agent
//
// Single binary, dev-mode runs control plane on same host so polls localhost.

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/bootwatch"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/family"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/regionalcache"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// agentVersion is stamped at build time via -ldflags "-X main.agentVersion=git:<sha>"
// (infra/deploy-bundle.sh). It MUST be a var, not a const — the Go linker's -X
// can only override variables, so the old `const` silently ignored the flag and
// every host reported "0.1.0" forever. Sent to the CP in register() (re-run on
// each startup) so hosts.agent_version reflects the ACTUAL running build after a
// rolling upgrade — the only CP-side signal of what code a host is running.
var agentVersion = "dev"

// agentInstanceID is regenerated for every host-agent process. Version alone
// cannot prove a requested roll restarted an already-current binary; the
// Development acceptance verifier fences a workflow run against this value.
// It carries no host coordinate, credential, or tenant information.
var agentInstanceID = newAgentInstanceID()

func newAgentInstanceID() string {
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err == nil {
		return hex.EncodeToString(raw[:])
	}
	// crypto/rand failure is already a host-fatal class elsewhere. This fallback
	// retains a process-unique, bounded identifier so the host stays observable
	// rather than silently reusing a prior restart generation.
	return fmt.Sprintf("boot-%d-%d", os.Getpid(), time.Now().UnixNano())
}

const (
	chBinary              = "/usr/local/bin/cloud-hypervisor"
	periodicCasGCInterval = 6 * time.Hour
)

var (
	cpURL      = envOr("CONTROL_PLANE_URL", "http://127.0.0.1:3000")
	adminToken = envOr("ADMIN_TOKEN", "dev_admin_token_change_me")
	// Preserve a bootstrap credential separately from adminToken only when it
	// has the exact issued htok_ shape. Startup normally replaces adminToken
	// with the persisted host key; this retained value is then usable for one
	// narrowly scoped recovery retry of the initial /register request only.
	// It is never used for heartbeats, commands, or any other host route.
	initialRegisterBootstrapToken = validInitialRegisterBootstrapToken(adminToken)
	persistedHostKeyAtBoot        bool
	// The control plane recorded alongside the persisted key, and whether it
	// disagrees with CONTROL_PLANE_URL. Set once at boot; see
	// hostKeyControlPlaneFile.
	hostKeyMintedBy string
	// host→CP credential OVERRIDE. When PT_HOST_KEY is set it pins the outbound
	// bearer (operator escape hatch). When EMPTY (the default) the bearer tracks
	// adminToken via bearerToken() — and adminToken becomes the per-host pt_live_…
	// key (scopes host:*, name host:<id>) the CP mints at bootstrap /register,
	// which we persist and re-adopt on restart. That's required: the CP's
	// hostSelfGuard is fail-closed and rejects the shared ADMIN_TOKEN (hostId=null)
	// on host-self routes. Freezing hostKey to the boot token here (the old code)
	// left every poll authenticating as the consumed bootstrap / shared token →
	// 403 "host credential not authorized for this host id".
	hostKey = envOr("PT_HOST_KEY", "")
	hostID  = envOr("HOST_ID", "")
	// NO DEFAULT, on purpose — see the fail-loud check at the top of main().
	// A guessed region silently produces a snapshot-compat family that no peer
	// shares, which reads as a perfectly healthy host that nothing can migrate
	// to or from.
	region = envOr("REGION", "")
	zone   = envOr("ZONE", "")
	// Snapshot-compatibility family. Computed once from /proc/cpuinfo +
	// region (see family.go); never changes within a host-agent process
	// lifetime. The empty-string default means "host predates this
	// taxonomy" and the CP treats it as no-cross-host-migration —
	// safe degradation, never silent misclassification.
	hostFamily = family.Detect(region)
	// Raw CPU model string ("…E5-2620 v3 @ 2.40GHz"). Reported to the CP as
	// the migration-compatibility key: it pins vendor + microarch + TSC clock,
	// all of which CH's --restore requires to match. family alone (microarch)
	// is too coarse — two Haswell SKUs with different clocks fail at resume.
	hostCpuModel = family.CPUModel()
	publicIP     = envOr("PUBLIC_IP", "")
	// Private-network IP (optional). When set (e.g. a Scaleway Private Network /
	// vSwitch / VPC interface), the CP prefers it for the :18048 control-plane RPC
	// path — lower latency, no public egress, isolated. Empty = CP uses publicIP,
	// so non-PN hosts are unchanged.
	internalIP = envOr("PT_INTERNAL_IP", "")
	dataRoot   = envOr("DATA_ROOT", "/var/platinum/data")
	hostIDFile = envOr("HOST_ID_FILE", "/var/lib/platinum/host-id")
	// Long-lived host api key persisted across restarts. Written the first
	// time /register returns one (i.e. when we registered via a bootstrap
	// token). On every subsequent restart we load it and use it as the
	// Authorization bearer — the bootstrap token is single-use and would
	// 401 on the first /commands/poll if we kept using it.
	hostKeyFile = envOr("HOST_API_KEY_FILE", "/var/lib/platinum/host-api-key")
	// Written once this process has registered. platinum-edge-env-sync waits for it, so it
	// renders the edge's bearer from the key this boot settled on rather than a key from
	// another control plane that the register is about to replace. Lives on tmpfs: a
	// reboot clears it.
	hostRegisteredFile = envOr("PT_HOST_REGISTERED_FILE", "/run/platinum/host-registered")
)

// hostKeyAdoptedThisProcess is set when /register returned a new per-host key.
var hostKeyAdoptedThisProcess bool

func clearHostRegistered() { _ = os.Remove(hostRegisteredFile) }

func markHostRegistered() {
	if err := os.MkdirAll(filepath.Dir(hostRegisteredFile), 0755); err == nil {
		err = os.WriteFile(hostRegisteredFile, []byte(time.Now().UTC().Format(time.RFC3339)+"\n"), 0644)
		if err == nil {
			return
		}
	}
	log.Printf("[host-agent] could not write %s; platinum-edge-env-sync falls back to its timeout", hostRegisteredFile)
}

// kickEdgeEnvSync re-renders the edge's control-plane bearer after this process adopted a
// new host key. At boot the sync unit is usually still waiting for hostRegisteredFile, and
// starting an active oneshot is a no-op; after an agent restart it runs the sync again.
// Hosts without the unit (no edge proxy) ignore the error.
func kickEdgeEnvSync() {
	if _, err := exec.LookPath("systemctl"); err != nil {
		return
	}
	_ = exec.Command("systemctl", "--no-block", "start", "platinum-edge-env-sync.service").Run()
}

// A host key is minted BY one control plane and is meaningless to any other:
// it is a row in that control plane's database, bound to a host id in the same
// database. The key file survives every restart and is preferred over
// ADMIN_TOKEN, so re-pointing CONTROL_PLANE_URL at a different control plane
// left the agent presenting a credential the new one had never issued. It then
// answered 403 "host credential not authorized for this host id" for ever, the
// host never appeared in its fleet, and the only thing an operator saw was
// {"error":"no capacity"} from creates.
//
// Recording which control plane minted the key is what makes that legible, and
// it is also what makes a supported re-home possible: a key belonging to
// somewhere else is not a credential to keep retrying, it is a credential to
// set aside in favour of the bootstrap token the operator supplied.
func hostKeyControlPlaneFile() string { return hostKeyFile + ".control-plane" }

func loadHostKeyControlPlane() string {
	b, err := os.ReadFile(hostKeyControlPlaneFile())
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func saveHostKeyControlPlane(url string) {
	if err := os.WriteFile(hostKeyControlPlaneFile(), []byte(url), 0600); err != nil {
		log.Printf("[host-agent] could not record the control plane for the host key: %v", err)
	}
}

// hostKeyBelongsToAnotherControlPlane is true only when we KNOW the key was
// minted elsewhere. An absent record means the key predates this bookkeeping,
// which must keep working exactly as before — a missing file is never evidence
// of a re-home.
func hostKeyBelongsToAnotherControlPlane(recorded, current string) bool {
	recorded, current = strings.TrimRight(strings.TrimSpace(recorded), "/"), strings.TrimRight(strings.TrimSpace(current), "/")
	return recorded != "" && current != "" && recorded != current
}

// hostCredentialRehomeAdvice is the one line an operator needs when a control
// plane refuses this host's own credential. It names the file to remove, the
// two control planes involved, and the action — nothing else about it is
// discoverable from either side of the connection.
// noteHostCredentialRefused turns a repeated 403 on a host-self route into one
// actionable line a minute. Rate-limited for the same reason the heartbeat
// failure log is: this loop runs twice a second and the condition persists
// until an operator acts.
var hostCredentialRefusedState struct {
	sync.Mutex
	last time.Time
}

func noteHostCredentialRefused(err error) {
	if !isHTTPStatus(err, http.StatusForbidden) && !isHTTPStatus(err, http.StatusUnauthorized) {
		return
	}
	hostCredentialRefusedState.Lock()
	speak := time.Since(hostCredentialRefusedState.last) > time.Minute
	if speak {
		hostCredentialRefusedState.last = time.Now()
	}
	hostCredentialRefusedState.Unlock()
	if !speak {
		return
	}
	log.Printf("[host-agent] THIS CONTROL PLANE IS REFUSING THIS HOST'S CREDENTIAL — the host will receive no work and creates will report no capacity: %s",
		hostCredentialRehomeAdvice(hostKeyMintedBy, cpURL))
}

func hostCredentialRehomeAdvice(recorded, current string) string {
	from := recorded
	if from == "" {
		from = "an unrecorded control plane"
	}
	return fmt.Sprintf("this host's persisted key in %s was minted by %s but CONTROL_PLANE_URL is now %s; "+
		"to re-home, set ADMIN_TOKEN to a fresh htok_ bootstrap token for the new control plane and restart the agent "+
		"(or remove %s and %s to force a clean registration)",
		hostKeyFile, from, current, hostKeyFile, hostKeyControlPlaneFile())
}

var initialRegisterBootstrapTokenShape = regexp.MustCompile(`^htok_[A-Za-z0-9]{8,128}$`)

func validInitialRegisterBootstrapToken(token string) string {
	token = strings.TrimSpace(token)
	if !initialRegisterBootstrapTokenShape.MatchString(token) {
		return ""
	}
	return token
}

// loadOrInitHostID reads /var/lib/platinum/host-id (persisted across restarts)
// or returns "" so register() will create a new one.
func loadHostID() string {
	if hostID != "" {
		return hostID
	}
	if b, err := os.ReadFile(hostIDFile); err == nil {
		return strings.TrimSpace(string(b))
	}
	return ""
}
func saveHostID(id string) {
	_ = os.MkdirAll(filepath.Dir(hostIDFile), 0755)
	_ = os.WriteFile(hostIDFile, []byte(id), 0644)
}

// loadHostKey returns the persisted long-lived host api key (minted by the
// CP at first /register) if it exists, otherwise "". When non-empty it
// supersedes whatever ADMIN_TOKEN env says — relevant on the post-register
// restart and on every restart after that.
func loadHostKey() string {
	if b, err := os.ReadFile(hostKeyFile); err == nil {
		return strings.TrimSpace(string(b))
	}
	return ""
}

// saveHostKey persists the api key returned by /register. Mode 0600 — only
// root reads it. Best-effort: a write failure is logged but doesn't abort
// startup (the in-memory adminToken still works for this process's lifetime).
func saveHostKey(token string) {
	if err := os.MkdirAll(filepath.Dir(hostKeyFile), 0700); err != nil {
		log.Printf("[host-agent] could not mkdir for host key: %v", err)
		return
	}
	if err := os.WriteFile(hostKeyFile, []byte(token), 0600); err != nil {
		log.Printf("[host-agent] could not persist host key: %v", err)
		return
	}
	// Written second and only after the key itself, so the record can never
	// claim a control plane for a key that was not stored.
	saveHostKeyControlPlane(cpURL)
}

// In-memory registry of running VM processes (by sandbox id).
type vmEntry struct {
	cmd      *exec.Cmd
	jailDir  string
	apiSock  string
	vsockCid uint32
	tapName  string
	ip       string // 10.42.0.X
	mac      string
	// cpu + ramMb track the resource spec so we can recreate the per-VM
	// cgroup scope on stop/start cycles (loadAndResume). 0 when launched
	// by older code paths that didn't carry the spec through.
	cpu   int
	ramMb int
	// resumedOndemand: this CH session was started via --restore
	// memory_restore_mode=ondemand (loadAndResume), so its guest RAM may be
	// only PARTIALLY resident — snapshotting it before UFFD prefault has
	// finished writes an incomplete memory image whose resume is a braindead
	// guest (vsock binds, agent never answers; observed live 2026-06-10/13
	// on every second stop→start cycle). pauseAndSave's snapshot-safety gate
	// degrades such stops to disk-only unless the prefault-done marker
	// confirms full residency. Persisted as <jailDir>/resumed-ondemand so it
	// survives host-agent restarts; entryFromDisk repopulates it.
	resumedOndemand bool
	// chState is the hypervisor's own vm.info state (Running, Paused, ...) as
	// read by entryFromDisk. Only recovery reads it, to tell a VM to adopt from
	// the leftover of a stop whose kill never landed (recovery.IsGhost).
	chState string
	// epoch uniquely identifies THIS boot of the sandbox. The vms map is keyed
	// by sandboxID, which a stop→start / resize reuses for a brand-new VM — so
	// the boot-watchdog carries the epoch it was spawned with and only acts while
	// vms[id].epoch still matches, otherwise a stale watchdog from the previous
	// boot could reap the healthy replacement. Assigned from bootEpochCounter.
	epoch uint64
	// commands counts the boot and teardown commands that ended while this VM
	// was up (holdBootAgainstStaleReap): a start can answer with the VM that is
	// already running, which boots none. Guarded by vmsMu.
	commands uint64
	// bootReady flips true the first time the in-VM agent answers a probe for
	// THIS boot (set by the create gate, the heartbeat, or the watchdog). A box
	// that ever came up — including one later paused/snapshotted, which then
	// stops answering — is never a watchdog reap candidate. Guarded by vmsMu.
	bootReady bool
	// liveRange is what this boot can be resized to live (live_resize.go):
	// set by startVMAt from its plan, read from `ch-remote info` once for a
	// restored or adopted VM. nil until known. Guarded by vmsMu.
	liveRange *liveResizeRange
	// gpus is how many GPUs this boot was given, and gpuClaim its claim on them
	// (gpu.go). The count outlives the claim: a stop whose hypervisor exits
	// under it still records what the next start has to claim.
	gpus     int
	gpuClaim uint64
}

// bootEpochCounter hands each startVM a unique, monotonic boot id. See vmEntry.epoch.
var bootEpochCounter atomic.Uint64

var (
	vmsMu sync.Mutex
	vms   = map[string]*vmEntry{}

	// IP allocator (ipMu, ipOffset, nextIPNum, usedIPs) moved to network.go.
	// Network constants (bridgeName, hostGwIP, netmask*, ipMinNum, ipMaxNum)
	// also there.

	// S3 client for cross-host archive offload (Scaleway / R2 / AWS / MinIO).
	// nil when PT_S3_* env vars aren't set — in that case archive falls back
	// to local-only and unarchive cross-host fails fast with a clear error.
	s3Client *s3.Client
	// Optional disposable regional CAS tier between host-local L1 and S3.
	// Built unconditionally at boot (see NewHostManagerFromEnv) and never
	// nil past that point: whether it actually does anything is a
	// per-heartbeat control-plane decision (hosts.regional_cache_enabled),
	// not a local boot-time flag. A Manager nobody has granted anything to
	// fails every call open to S3, so this preserves the pre-L2 data path
	// exactly on any host the control plane hasn't turned L2 on for.
	regionalCacheClient     *regionalcache.Manager
	regionalCacheHTTPConfig regionalcache.Config

	// Chunked content-addressed template materializer. Initialized alongside
	// s3Client when S3 is configured. nil ⇒ chunked templates are unsupported
	// on this host (legacy host-pinned templates still work).
	casMat *cas.Materializer
	// Background chunk pre-warmer. Pulls the chunks of region-matched
	// chunked templates that this host hasn't already materialized, so
	// the next cold spawn hits the chunks-cached fast path (~800 ms)
	// instead of the cold path (5-100 s). Throttled by CPU%.
	casWarm *cas.Warmer
)

func regionalProducerCache() cas.ProducerEncodedChunkCache {
	if regionalCacheClient == nil {
		return nil
	}
	return regionalCacheClient
}

// Latest CP-provided keep-list for snapshot-template eviction (the set of
// snapshot-templates/<name> dirs the fleet wants alive) + template manifest
// keys (dir → S3 manifest key) for sidecar-less rootfs eviction. Refreshed on
// every heartbeat response. The 1 h sweep reads them under evictStateMu.
// Both are fail-closed: an empty keepSnapshots evicts NO snapshots (so a CP
// hiccup can't wipe a live stateful snapshot), and a missing manifest key
// leaves the rootfs sidecar-guard in place (no eviction without proof of S3).
var (
	evictStateMu     sync.RWMutex
	keepSnapshotSet  map[string]struct{}
	templateManifest map[string]string // template dir name → S3 manifest key
)

func setEvictState(keep []string, manifests map[string]string) {
	evictStateMu.Lock()
	defer evictStateMu.Unlock()
	if keep != nil {
		keepSnapshotSet = make(map[string]struct{}, len(keep))
		for _, k := range keep {
			keepSnapshotSet[k] = struct{}{}
		}
	}
	if manifests != nil {
		templateManifest = manifests
	}
}

// readInstalledVersion returns the contents of /etc/platinum/install-version
// (first non-empty line, trimmed). Written by install.sh from the tarball's
// shipped VERSION file. Cached after the first successful read because the
// content doesn't change between installs.
var installedVersionCache string
var installedVersionRead bool

func readInstalledVersion() string {
	if installedVersionRead {
		return installedVersionCache
	}
	installedVersionRead = true
	data, err := os.ReadFile("/etc/platinum/install-version")
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(data), "\n") {
		s := strings.TrimSpace(line)
		if s != "" {
			installedVersionCache = s
			return s
		}
	}
	return ""
}

// s3RestoreCtx returns a context bounded by PT_S3_RESTORE_TIMEOUT_S (default
// 600 s = 10 min). Without this, a hung S3 backend wedges restore_from_backup
// / sandbox.unarchive forever: the visibility_timeout on the CP eventually
// reaps the command, but the goroutine on this host stays blocked on the
// underlying TCP read holding the temp file open. 10 min is comfortably
// above an 8 GiB backup tar over a slow link; tighten with the env var when
// you know your bucket is local.
func s3RestoreCtx(parent context.Context) (context.Context, context.CancelFunc) {
	secs := parseEnvInt("PT_S3_RESTORE_TIMEOUT_S", 600)
	if secs <= 0 {
		secs = 600
	}
	return context.WithTimeout(parent, time.Duration(secs)*time.Second)
}

func parseEnvInt(k string, dflt int) int {
	v := os.Getenv(k)
	if v == "" {
		return dflt
	}
	n := 0
	fmt.Sscanf(v, "%d", &n)
	return n
}

// Network constants + allocIP/releaseIP/encodeIP moved to network.go.

// Env vars stashed per-sandbox between the sandbox.create command arriving and
// startVM running. Drained on use. startVM writes them as KEY=VALUE lines into
// the overlay rootfs at /etc/pt-env via debugfs, BEFORE CH boots — pt-init
// reads that file and seeds /etc/environment + its own exec env so the image
// entrypoint and any auto-started services (s6, systemd, kortix-supervisor)
// see the env on first start. Replaces the prior base64-on-cmdline trick that
// silently truncated past the ~1KB Linux COMMAND_LINE_SIZE ceiling.
var (
	envVarsMu      sync.Mutex
	pendingEnvVars = map[string]map[string]string{}
)

// bootRetrying marks sandboxes whose cold-boot is mid RETRY (the create handler
// relaunches a stalled guest once — see sandbox.create). While set, an attempt's
// CH death must NOT publish failed-start to the CP via releaseDeadVM: the retry
// may still succeed and the handler will publish the authoritative final state.
// Without this, attempt-1's natural CH death races the handler's `running` update
// and can flip a healthy sandbox to failed-start on the CP. Resource cleanup in
// releaseDeadVM (TAP/IP/GPU) still runs — only the CP state publish is suppressed.
var (
	bootRetryingMu sync.Mutex
	bootRetrying   = map[string]bool{}
)

func setBootRetrying(sandboxID string, on bool) {
	bootRetryingMu.Lock()
	if on {
		bootRetrying[sandboxID] = true
	} else {
		delete(bootRetrying, sandboxID)
	}
	bootRetryingMu.Unlock()
}

func isBootRetrying(sandboxID string) bool {
	bootRetryingMu.Lock()
	defer bootRetryingMu.Unlock()
	return bootRetrying[sandboxID]
}

// coldBootAttemptDeadlines is the staged relaunch schedule for a cold boot
// (sandbox.create and sandbox.clone): short first deadlines escape a transient
// virtio/vsock activation miss in seconds; later ones let a genuinely slow but
// healthy boot finish. The total stays under the control plane's wait.
func coldBootAttemptDeadlines() []time.Duration {
	return []time.Duration{8 * time.Second, 8 * time.Second, 12 * time.Second, guestReadyTimeout()}
}

// launchCloneAndWaitReady boots a disk-copy clone and waits for its in-VM
// agent, relaunching the clone on the same staged deadlines as sandbox.create
// when the guest does not answer (the intermittent CH virtio/vsock
// activation miss). launch copies the snapshot's disk and starts a fresh CH;
// ready waits for the in-VM agent. The caller publishes the final state.
func launchCloneAndWaitReady(sandboxID string, launch func() (string, error), ready func(string, time.Duration) bool) (string, bool, error) {
	deadlines := coldBootAttemptDeadlines()
	var ip string
	var err error
	setBootRetrying(sandboxID, true)
	defer setBootRetrying(sandboxID, false)
	for attempt, deadline := range deadlines {
		chLogOff := chLogSize(jailDirFor(sandboxID))
		ip, err = launch()
		if err != nil {
			return ip, false, err
		}
		if ready(sandboxID, deadline) {
			return ip, true, nil
		}
		if denied := chLaunchDenied(jailDirFor(sandboxID), chLogOff); denied != "" {
			stopVM(sandboxID)
			log.Printf("[host-agent] %s %s — not relaunching clone (attempt %d/%d)", sandboxID, denied, attempt+1, len(deadlines))
			return ip, false, nil
		}
		stopVM(sandboxID)
		if attempt+1 < len(deadlines) {
			log.Printf("[host-agent] %s guest not ready after clone — relaunching (attempt %d/%d failed)", sandboxID, attempt+1, len(deadlines))
		}
	}
	return ip, false, nil
}

// bootActive counts guests currently in their cold-boot window (from the moment
// the spawn goroutine starts materialize/clone until the guest reaches vsock-
// ready or fails all attempts). It is the I/O-contention guard for cold boots.
//
// WHY: a co-resident `podman build` (per-project ppwarm bake) or the cas-warmer's
// per-chunk stat sweep saturates the disk queue enough that a booting guest's
// virtio-blk reads stall past the ready deadline — the guest never reaches
// vsock-ready and the whole create fails 4/4 attempts (~60s + failed-start,
// isolated on prod 2026-07-08: EVERY new-project first session failed because
// comp kicks a ppwarm build on the same host as the boot). ionice/nice + the
// pt-builds.slice CPU cap were NOT enough — the failure is disk-latency, not CPU.
//
// A cold boot only needs ~2-10s of unstarved I/O to bring the guest up. So while
// ANY guest is booting we (1) pause the cas-warmer and (2) hold new build heavy-
// phases off. Both are background/async — deferring them a few seconds costs
// nothing user-facing but keeps the boot's rootfs reads off a saturated queue.
var (
	bootActiveMu sync.Mutex
	bootActive   int
)

func addBootActive(delta int) {
	bootActiveMu.Lock()
	bootActive += delta
	if bootActive < 0 {
		bootActive = 0
	}
	bootActiveMu.Unlock()
}

// guestBooting reports whether any guest is in its cold-boot window right now.
// Read by the cas-warmer throttle and the build slot acquire to yield the disk.
func guestBooting() bool {
	bootActiveMu.Lock()
	defer bootActiveMu.Unlock()
	return bootActive > 0
}

// peekPendingEnv returns the per-sandbox env map WITHOUT draining it. Caller
// writes it into the overlay rootfs before CH boots.
//
// NON-DRAINING is load-bearing: the cold-boot RETRY (see sandbox.create)
// re-clones a FRESH overlay from the template on every attempt (cp --reflink in
// startVM), which wipes the /etc/pt-env that a prior attempt wrote. So each
// attempt MUST re-inject the env — if this drained on the first read, the
// retried guest would boot with NO env (no KORTIX_TOKEN → the in-VM daemon 503s
// forever, "running" but never session-ready). The env is cleared exactly once,
// via clearPendingEnv, after the boot loop terminates (running or failed-start).
func peekPendingEnv(sandboxID string) map[string]string {
	envVarsMu.Lock()
	defer envVarsMu.Unlock()
	m, ok := pendingEnvVars[sandboxID]
	if !ok || len(m) == 0 {
		return nil
	}
	return m
}

// clearPendingEnv drops the stashed env for a sandbox. Called once the boot loop
// has finished (every attempt re-reads via peekPendingEnv, so we only clear at
// the very end) so the map doesn't grow unbounded.
func clearPendingEnv(sandboxID string) {
	envVarsMu.Lock()
	delete(pendingEnvVars, sandboxID)
	envVarsMu.Unlock()
}

// Valid POSIX env key: starts with [A-Za-z_], rest is [A-Za-z0-9_]. Same check
// pt-init does implicitly via shell `export` — reject anything that would
// confuse the parser before it ever reaches the guest.
var envKeyRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// ptEnvB64Marker prefixes a VALUE in /etc/pt-env whose real content contains a
// newline (or NUL) and was therefore base64-encoded to survive the line-based
// file format. pt-init / pt-apply-env strip this marker and base64-decode.
//
// WHY THIS EXISTS: /etc/pt-env is parsed one KEY=VALUE per physical line (the
// guest splits on the FIRST '=' and takes the rest of the LINE). A raw newline
// in a value breaks that — a multi-line value spills onto phantom lines. The
// old code just DROPPED any newline-containing value (`continue`), which
// silently ate KORTIX_INITIAL_PROMPT for every Slack/trigger/cron session (the
// Slack instruction prompt is ~2.8 KB across ~44 lines). The daemon then booted
// with an empty prompt, created an opencode session but never ran a turn, and
// the user's first message loaded forever. Base64 keeps the value on ONE line
// so it round-trips intact; the marker tells the guest to decode. The marker
// bytes ('!','b','6','4','!') and base64's alphabet never overlap, and base64
// output contains no newline, so it's unambiguous and line-safe.
const ptEnvB64Marker = "!b64!"

// encodeEnvValue returns a value safe to write as a single `KEY=<value>` line in
// /etc/pt-env. Values with no newline/NUL pass through verbatim (the common
// case); a value containing either is base64-encoded and marked so the guest
// decodes it. Never drops the var.
func encodeEnvValue(v string) string {
	if !strings.ContainsAny(v, "\n\x00") {
		return v
	}
	return ptEnvB64Marker + base64.StdEncoding.EncodeToString([]byte(v))
}

// buildPtEnvFile formats an env map into the /etc/pt-env line format, encoding
// multiline values so none are silently dropped. Shared by the cold-boot
// overlay writer and the warm-restore guest writer so both round-trip identically.
func buildPtEnvFile(env map[string]string) string {
	var b strings.Builder
	for k, v := range env {
		if !envKeyRE.MatchString(k) {
			continue
		}
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(encodeEnvValue(v))
		b.WriteByte('\n')
	}
	return b.String()
}

// writeEnvIntoOverlay drops a KEY=VALUE file into the cloned overlay's
// /etc/pt-env via debugfs (no mount needed — debugfs ships with e2fsprogs
// and operates on the raw ext4 image). pt-init reads this BEFORE exec'ing
// the image entrypoint, so user env is in the initial process environment
// just like Docker's `-e VAR=VALUE`.
//
// Why a file in the overlay instead of kernel cmdline:
//   - cmdline has a ~1KB ceiling on Linux x86 (COMMAND_LINE_SIZE)
//   - cmdline truncation is silent — pt-init's parse just sees garbage
//   - real envs (Kortix session env ≈ 1.5KB) blow past it routinely
//
// Why a file in the overlay instead of post-boot vsock writeFile:
//   - services started by s6/init at boot would already be running with
//     empty env by the time the post-boot write lands → permanent broken
//     state unless the supervisor restarts
//
// fly.io's `/fly/run.json` and superfly/init-snapshot do exactly this.
func writeEnvIntoOverlay(overlayPath string, env map[string]string, jailDir string) error {
	if len(env) == 0 {
		return nil
	}
	// Multiline values (e.g. the Slack initial prompt) are base64-encoded so they
	// survive the line-based /etc/pt-env format instead of being silently dropped.
	body := buildPtEnvFile(env)
	if len(body) == 0 {
		return nil
	}
	var b strings.Builder
	b.WriteString(body)
	// Stage the env contents on the host filesystem — debugfs `write` copies
	// from a host path into the ext4 image. Live in jailDir so cleanup tracks
	// the sandbox lifecycle.
	stagedPath := filepath.Join(jailDir, "env")
	// Ensure the jail dir exists rather than assuming it. It IS created earlier
	// in the create path (MkdirAll at the top of spawnVM), ~78 lines up — but on
	// 2026-08-09 prod produced a run of
	//
	//   [failed_start] inject boot environment: stage env file:
	//   open /var/platinum/data/vms/sbx_…/env: no such file or directory
	//
	// which means it was gone by the time we got here. The host was churning
	// through failed creates at load 29 with sandboxes stuck in provisioning, so
	// the likely author is a cleanup from a PREVIOUS attempt on the same sandbox
	// removing the directory out from under the current one — the same shape as
	// the CAS temp-file race fixed today.
	//
	// Re-creating is unconditionally safe: MkdirAll on an existing directory is
	// a no-op, and the alternative is that a whole sandbox create dies because a
	// directory we are about to write into went missing. This does not fix the
	// race — the concurrent RemoveAll is still wrong and worth hunting — it
	// stops that race from costing a customer their sandbox.
	if err := os.MkdirAll(jailDir, chPerVMPrivateDirPerm()); err != nil {
		return fmt.Errorf("stage env file: recreate jail dir: %w", err)
	}
	if err := os.WriteFile(stagedPath, []byte(b.String()), 0644); err != nil {
		return fmt.Errorf("stage env file: %w", err)
	}
	defer os.Remove(stagedPath)
	// debugfs script: remove any prior file (idempotent — fresh overlay
	// shouldn't have one, but pool-restore paths might), then write the
	// staged file at /etc/pt-env. /etc always exists on every base image.
	script := fmt.Sprintf("rm /etc/pt-env\nwrite %s /etc/pt-env\n", stagedPath)
	t := guestFS(overlayPath, "debugfs", "-w", "-f", "-", overlayPath) // guestfs_jail.go
	t.Reads = []string{stagedPath}
	t.Stdin = []byte(script)
	out, err := t.combinedOutput()
	if err != nil {
		return fmt.Errorf("debugfs write env: %w: %s", err, out)
	}
	return nil
}

// setupTAP / teardownTAP moved to network.go.

// tuneKSM sets aggressive KSM parameters at startup. Default is pages_to_scan=100 +
// sleep_millisecs=100; we crank it up so cross-clone page dedup converges faster
// after pool refills or burst-create. Costs a small amount of CPU on otherwise-idle
// cores, gains a lot of memory back. Best-effort — silently skips if /sys/kernel/mm/ksm
// isn't writable (non-host environments).
// tuneKSM moved to ksm.go

// singletonLock is held for the whole process lifetime so the flock isn't
// released. Never closed.
var singletonLock *os.File

// acquireSingletonLock takes an exclusive flock on <dataRoot>/.host-agent.lock
// BEFORE we recover VMs or poll any commands. If another host-agent already
// holds it — e.g. a leftover/duplicate systemd unit left behind by a rename
// (platinum-host-agent vs platinum-host-agent) — we refuse to start instead of
// crash-looping and stealing commands out of the shared queue (which strands
// sandboxes in stopping/starting). The lock is released automatically on
// process exit, so a genuine restart/handoff still works. We idle before
// exiting so a mis-deployed duplicate logs once a minute instead of
// hot-spinning under Restart=always.
func acquireSingletonLock() {
	path := filepath.Join(dataRoot, ".host-agent.lock")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		log.Fatalf("[host-agent] cannot open singleton lock %s: %v", path, err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		log.Printf("[host-agent] REFUSING TO START: another host-agent already holds %s (%v). "+
			"Only one host-agent per data root — remove the duplicate systemd unit. Idling 60s.", path, err)
		time.Sleep(60 * time.Second)
		os.Exit(0)
	}
	singletonLock = f // keep open for process lifetime; never close
	log.Printf("[host-agent] singleton lock acquired (%s)", path)
}

// quietCmdReceipt are the ops whose "[host-agent] cmd … op=" receipt line is
// not logged. A volume.gateway.merge is background work the gateway runs ~35
// times a minute on a busy host, and its own [perf] volgw line already says what
// it did: its receipt line was a quarter of a prod host's journal (2026-11-15,
// .121: 1,059 of 4,478 lines in 30 min). Every other op keeps it, because the
// latency attribution reads it (apps/api/src/hostPollTiming.ts, alert-cron's
// stop hint).
var quietCmdReceipt = map[string]bool{"volume.gateway.merge": true}

func main() {
	// The volume daemon is this binary run as a child of the agent; see
	// vol_daemon.go. It must not take the agent's singleton lock.
	if len(os.Args) > 1 && os.Args[1] == voldSubcommand {
		runVoldChild()
		return
	}
	// One e2fsprogs run over a guest's filesystem, in its jail (guestfs_jail.go).
	if len(os.Args) > 1 && os.Args[1] == guestFSJailSubcommand {
		runGuestFSJailChild()
		return
	}
	// A template build, in the VM it was given (build_vm_guest.go).
	if len(os.Args) > 1 && os.Args[1] == buildVMSubcommand {
		runBuildVMGuest()
		return
	}
	// One-shot CAS chunk GC. Runs WITHOUT the singleton lock / server so an
	// operator can invoke it alongside the live agent:
	//   host-agent --cas-gc-dryrun   (report orphaned chunks, delete nothing)
	//   host-agent --cas-gc          (reclaim them; safe — chunks are S3-backed)
	for _, a := range os.Args[1:] {
		if a == "--cas-gc" || a == "--cas-gc-dryrun" {
			cfg := s3.FromEnv()
			if !cfg.Enabled() {
				log.Fatalf("[cas-gc] S3 not configured (PT_S3_* unset)")
			}
			c, err := s3.New(cfg)
			if err != nil {
				log.Fatalf("[cas-gc] s3 init: %v", err)
			}
			s3Client = c
			if err := casGC(a == "--cas-gc-dryrun"); err != nil {
				log.Fatalf("[cas-gc] %v", err)
			}
			return
		}
	}
	// A host may NOT guess where it is.
	//
	// region feeds the snapshot-compat family (vendor-microarch-region), which
	// gates migration and cross-host restore. A wrong value is not a cosmetic
	// mislabel: the host shares no family with its own rack-mates, so nothing
	// can migrate to or from it and cross-host restores refuse — all while it
	// looks perfectly healthy and keeps accepting work.
	//
	// This used to default to "fr-par"/"fr-par-2", a region this fleet does not
	// have. PROD 2026-08-05: node-2's replacement came up in AMS-2 with REGION
	// unset, registered as fr-par, and carried family amd-siena-fr-par while
	// every peer carried amd-siena-eu-west. Nothing reported a problem. Refuse
	// to start instead — install.sh already hard-requires PROVIDER_REGION for
	// exactly this reason, and every host in the fleet sets both today.
	if region == "" || zone == "" {
		log.Fatalf("[host-agent] REGION and ZONE must be set in /etc/platinum/host.env (got REGION=%q ZONE=%q). They set hosts.region/zone and the snapshot-compat family; a guessed value silently mis-places workloads.", region, zone)
	}
	acquireSingletonLock()
	// Process-wide memory hygiene, BEFORE anything else runs: PR_SET_DUMPABLE=0
	// (a dumpable process can be core-dumped into whatever core_pattern names,
	// and its /proc/PID/mem is readable by the real uid — either is a complete
	// read of the credential arena), the RLIMIT_CORE assertion, and the mlock'd
	// arena itself. Memoized, so the later call from hydrateSecretLeases is
	// free. A failure here disables org secrets and nothing else.
	if err := secretsBootHardening(); err != nil {
		log.Printf("[secrets] process hardening incomplete: %v — org secrets will not be armed on this host", err)
	}
	// Before register() reports a GPU count, and after the arena: this can wait for
	// an earlier agent's scrub, and a deploy looks for the arena within seconds.
	initGPUs() // gpu.go
	if publicIP == "" {
		// Tried three times, then the last known address — see publicip.go.
		publicIP = resolvePublicIP(detectPublicIP, filepath.Join(dataRoot, "public-ip"), 3, 2*time.Second)
	}
	log.Printf("[host-agent] v%s host_id=%s region=%s/%s public_ip=%s family=%q", agentVersion, hostID, region, zone, publicIP, hostFamily)

	// Error tracking. No-op until PT_SENTRY_DSN is set. guard("main") reports a
	// panic on the main goroutine before it crashes; flush drains on shutdown.
	initObservability(agentVersion, hostID, region)
	// Disk-failure alerting: mdmonitor is dead fleet-wide (see startRaidWatch).
	startRaidWatch()
	defer flushObservability()
	defer guard("main")
	// Let the CAS layer reach the same channel. It cannot import captureErr
	// (cmd imports internal/cas, not the other way round), and the events it
	// has to report — a chunk served out of the quarantine namespace — are
	// fleet-wide facts about the control-plane sweep, not per-host noise.
	cas.Report = captureErr
	if heartbeatEnabled() {
		log.Printf("[heartbeat] uptime heartbeat enabled (every ~%s)", heartbeatInterval)
	} else {
		log.Printf("[heartbeat] disabled (PT_HEARTBEAT_URL not set)")
	}

	// Before the first exec: os/exec needs /dev/null, and a launch-mode probe
	// that cannot run systemctl records the host as having no VM slice.
	ensureCoreCharNodes()
	tuneKSM()
	tuneGuestRAMHugePages()
	initLaunchMode()
	checkGPULaunch() // gpu.go: before register() reports a GPU count
	go chScopeIndexLoop()
	var err error
	// Unconditional: this used to be nil unless PT_REGIONAL_CACHE_ENABLED=1,
	// which froze the decision at boot and meant flipping the control-plane
	// canary did nothing to an already-running host. See
	// NewHostManagerFromEnv — a Manager with no client attached costs
	// nothing and fails every call open to S3, so building it always is
	// what lets hosts.regional_cache_enabled actually reach a live host.
	regionalCacheClient, err = regionalcache.NewHostManagerFromEnv(os.Getenv)
	if err != nil {
		log.Fatalf("[host-agent] regional cache: invalid configuration: %v", err)
	}
	regionalCacheClient.SetVerifier(cas.DecodeVerifyEncodedChunk)
	// The producer-deadness alarm (2026-08-21: a host missing its private-
	// network VLAN failed 100% of fills for hours with zero alerts).
	regionalCacheClient.SetAlertFunc(func(err error) {
		captureErr(err, "l2-producer-dead", map[string]string{"host": hostID})
	})
	defer regionalCacheClient.Close()
	// NOTE: assigns the package-level regionalCacheHTTPConfig (declared with
	// var above) — deliberately `=`, not `:=`, so this can't silently
	// shadow it with a function-local copy that the heartbeat loop below
	// never sees.
	var dynErr error
	regionalCacheHTTPConfig, dynErr = regionalcache.DynamicHTTPConfig(os.Getenv)
	switch {
	case dynErr == nil:
		// no-op
	case regionalCacheClient.HasStaticCredentials():
		// The legacy static path already validated these exact env vars
		// (same files) while building its own client above; reaching here
		// with an error would mean they changed on disk mid-boot. Either
		// way this operator explicitly configured static regional-cache
		// credentials, so a broken CA/cert file is their own mistake and
		// worth failing loud over, same as it always was.
		log.Fatalf("[host-agent] regional cache: invalid dynamic transport configuration: %v", dynErr)
	default:
		// No explicit legacy config on this host. PT_REGIONAL_CACHE_CA_FILE
		// / _CLIENT_CERT_FILE / _CLIENT_KEY_FILE are only ever set when an
		// operator means to use them — a stale path left over from a
		// decommissioned setup (or one that predates SPKI pinning, which
		// makes this CA pool unused for pinned endpoints anyway) must not
		// brick a host that boots the Manager unconditionally now. Log
		// loudly and fall back to the bare transport; discovery still
		// works, since pinned endpoints verify by SPKI, not by this CA.
		log.Printf("[host-agent] regional cache: dynamic transport config invalid, ignoring and using a bare transport (%v)", dynErr)
		regionalCacheHTTPConfig = regionalcache.Config{}
	}
	log.Printf("[host-agent] regional cache: manager online (control-plane canary-gated discovery; optional static fallback; fail-open to S3)")

	// Init S3 client for cross-host archive offload. Optional — if env vars
	// aren't set we keep the local-only behaviour. Logged either way so
	// the operator can see whether offload is on without grepping config.
	if cfg := s3.FromEnv(); cfg.Enabled() {
		c, err := s3.New(cfg)
		if err != nil {
			log.Printf("[host-agent] s3: init failed (%v) — archive will be local-only", err)
		} else {
			s3Client = c
			// regionalCacheClient is never nil (NewHostManagerFromEnv always
			// returns a live Manager now), and its methods are nil-receiver
			// safe besides, so wiring it in unconditionally can't repeat the
			// old typed-nil-interface trap (a nil *Manager assigned straight
			// into this interface would have been non-nil as an interface
			// value and routed every L1 miss through a nil receiver). Whether
			// L2 does anything from here is entirely the control plane's
			// per-heartbeat call, not this host's boot-time wiring.
			casMat = cas.NewMaterializerWithOptions(c.Mc(), c.Bucket(), c.KeyPrefix(), cas.MaterializerOptions{
				SeedTemplateRoot:  filepath.Join(dataRoot, "templates"),
				EncodedChunkCache: regionalCacheClient,
			})
			// Throttle the warmer when the host is genuinely busy serving
			// real spawns. The heartbeat already polls readCPUUsedAndStealPct(); use
			// the most recent sample. Above 70% real-CPU we pause warming
			// — the warmer's 5 s outer tick will re-check.
			// Throttle callback reads the atomic snapshot the heartbeat
			// publishes — NOT readCPUUsedAndStealPct() — because the warmer fires
			// many times per second during a fetch loop, and every call to
			// readCPUUsedAndStealPct mutates the prev-counters shared with the
			// heartbeat. Pre-fix that caused cpu_used_pct to oscillate
			// 99→5→99 in the dashboard. Now the heartbeat owns the sample
			// and broadcasts; the warmer just reads. 70% threshold unchanged.
			// Default 70% is conservative for shared-tenant hosts; on
			// dedicated cross-host-resume targets (warm-pool victims,
			// idle replicas) operators can bump it to 90+ via
			// PT_WARMER_CPU_LIMIT_PCT to keep the warmer running even
			// under template-build load. Lower bound 10 guards against
			// "warmer never runs" misconfiguration.
			warmerCpuLimit := 70.0
			if v := os.Getenv("PT_WARMER_CPU_LIMIT_PCT"); v != "" {
				if n, err := strconv.ParseFloat(v, 64); err == nil && n >= 10 && n <= 99 {
					warmerCpuLimit = n
				}
			}
			log.Printf("[host-agent] warmer cpu-throttle threshold: >%.0f%%", warmerCpuLimit)
			warmerDisk := &warmerDiskGate{}
			casWarm = cas.NewWarmerWithMaterializer(c.Mc(), c.Bucket(), func() bool {
				// Pause on EITHER a CPU ceiling OR an in-flight cold boot. The
				// warmer's per-chunk stat sweep (20480 stats per 20 GB template)
				// is disk-metadata-heavy; letting it run while a guest boots
				// stretches the guest's virtio-blk reads past the ready deadline
				// (root cause of the 2026-07-08 new-project first-boot failures).
				//
				// Optional cache writes yield before reclaim has to fight them.
				// Checked per chunk; resumes after real disk headroom recovers.
				return guestBooting() || latestCPUUsedPct() > warmerCpuLimit || warmerDisk.throttle()
			}, casMat)
			// Prove the credentials before claiming the capability. s3.New()
			// makes no network call, so this line used to assert "ready" on the
			// strength of four non-empty environment variables. A host whose
			// key is refused registers, passes its self-test, joins as ready,
			// and then fails every warmer cycle for the rest of its life — a
			// host that can only ever run templates it built itself, looking
			// from every dashboard exactly like a healthy idle one.
			//
			// Not fatal, deliberately: local archive and locally-built
			// templates still work, and a host that refuses to boot over this
			// is worse than one that boots and says what it cannot do.
			probeS3Readable(c, cfg)
			codec := "v1-raw"
			if cas.CompressEnabled() {
				codec = "v2-zstd"
			}
			log.Printf("[host-agent] cas: parallelism=%d codec=%s (PT_CAS_COMPRESS controls writer; readers handle both formats)",
				cas.DefaultParallelism(), codec)
		}
	} else {
		// regionalCacheClient now exists on every host regardless of local
		// config, so its mere presence can no longer stand in for "an
		// operator explicitly asked for regional cache". Only the legacy
		// static credential path is still that explicit an ask — S3
		// remains the only place L2 chunks would ever get materialized
		// into, so an operator who wired up static endpoints/token without
		// S3 configured really has made a mistake worth failing loud over.
		// A host that has simply never touched PT_REGIONAL_CACHE_* boots
		// fine without S3, same as always; the control plane's canary flag
		// just never has anywhere to plug in on that host, silently.
		if regionalCacheClient.HasStaticCredentials() {
			log.Fatal("[host-agent] regional cache: PT_S3_* origin must be configured")
		}
		log.Printf("[host-agent] s3: disabled (no PT_S3_ENDPOINT/BUCKET/ACCESS_KEY) — archive is local-only; chunked templates unsupported")
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	// Graceful shutdown wipes every credential. secretLeaseLoop does the same on
	// ctx.Done, but this covers the paths where the loop never started (secrets
	// disabled, an early fatal) and costs nothing when there is nothing armed.
	defer zeroizeAllSecrets("graceful shutdown")
	// The residential counters exist only in this process: spool them, so the
	// next one bills the bytes moved since the last report (upstream.go).
	defer finalizeAllResidential()

	// 1. Register (reuse persisted host id if any). If we have a persisted
	// host api key from a prior register, prefer it over the env-provided
	// token — the env one is the bootstrap token, which gets consumed on
	// first register and is no longer valid.
	hostID = loadHostID()
	clearHostRegistered()
	if k := loadHostKey(); k != "" && hostKey == "" {
		adminToken = k
		persistedHostKeyAtBoot = true
		hostKeyMintedBy = loadHostKeyControlPlane()
		if hostKeyBelongsToAnotherControlPlane(hostKeyMintedBy, cpURL) {
			// LOUD, once, at boot — before the first 403 that would otherwise be
			// the only symptom. A silent brick is the defect; a re-home that is
			// simply not authorized must still say what it tried and what to do.
			log.Printf("[host-agent] CONTROL PLANE CHANGED: %s", hostCredentialRehomeAdvice(hostKeyMintedBy, cpURL))
		} else {
			log.Printf("[host-agent] using persisted host api key from %s", hostKeyFile)
		}
	}
	id, err := register()
	if err != nil {
		captureErr(err, "register", nil)
		flushObservability()
		log.Fatalf("register: %v", err)
	}
	hostID = id
	saveHostID(hostID)
	log.Printf("[host-agent] registered as %s", hostID)
	startGPUResets() // gpu.go: they report under this host's id
	markHostRegistered()
	if hostKeyAdoptedThisProcess {
		kickEdgeEnvSync()
	}
	reportCHCapabilities()
	reportFlushDatasync()

	// Self-heal vsock trust: re-publish our :18048 cert to the CP (idempotent).
	// Closes the window where a failed install-time cert POST would leave us
	// registered-but-unschedulable with no automatic recovery.
	republishVsockCert()

	// 1.09. PT_SCOPE_BUS_PREWARM=1 (chscope_native_warm.go): open the native
	// admission's PID 1 connection while the host is idle, before 'ready' lets
	// the scheduler send the first burst (at most 2 x 2 s; off by default).
	prewarmScopeBus(ctx, createScopeBus)

	// 1.1. Self-test, then flip to 'ready'. /register parked us at
	// state='verifying' (for bootstrap-token-authed registers), so the CP
	// scheduler is currently skipping us. We won't get any sandbox.create
	// commands until we POST /state {state:'ready'}. If self-test fails the
	// host stays 'verifying' indefinitely (visible in the dashboard, no
	// user impact) until the operator fixes the issue and restarts.
	if err := runSelfTestAndMarkReady(); err != nil {
		log.Printf("[host-agent] self-test FAILED: %v — staying in 'verifying' state; scheduler will not place sandboxes here", err)
		// Don't exit — heartbeats keep flowing so the operator can see the
		// host + drain/delete it from the dashboard.
	}

	// 1.49. Build VMs of the agent before this one end here (build_vm_leftovers.go).
	endLeftBuildVMs()
	// 1.5. Recover in-memory vms map for any CH process still alive on disk.
	// Lets stop/exec/file ops keep working across host-agent restarts.
	recoverRunningVMs()
	// 1.505. Volumes: adopt (or start) the volume daemon, which recovers every
	// mount's device, and re-open the in-guest helper sockets of the VMs just
	// recovered. Before pollLoop, so no volume command runs ahead of it.
	volStartup(ctx)
	// 1.51. Re-apply the canonical egress policy to every VM we just recovered.
	//
	// nft rules are KERNEL state and survive an agent restart; proxyReg and the
	// lazy proxy listener do not. The control plane only replays a policy on a
	// FRESH TAP (start/resume/migrate), and a restart creates no TAP — so
	// without this a proxied sandbox comes back with its :80/:443 still
	// redirected into a proxy port that has no listener and no registry entry,
	// and its traffic blackholes silently. See the header block above
	// recoverEgressPolicies in egress.go for the full story and the tradeoff
	// (this makes the CP a hard dependency for boot recovery).
	//
	// ORDERING: must be AFTER recoverRunningVMs — it needs vms[] for each
	// sandbox's TAP name and address — and BEFORE pollLoop (1.9), which starts
	// running commands against these same sandboxes.
	recoverEgressPolicies()
	// Guest IPv6 waits for the line above (guestip6.go). Re-run the routed
	// layer now rather than on the next 30s capability tick, so sandboxes
	// created in that window are not booted without it.
	if err := ensureL2Isolation(); err != nil {
		log.Printf("[host-agent] WARN l2iso after egress recovery: %v", err)
	}
	// 1.52. The hot pauses an earlier agent left (hot_pause.go): adopted with
	// what is left of their window, or stopped. After recovery, the volume
	// daemon and the egress policies (a spill is a stop), before pollLoop, so
	// a start of one resumes it in place.
	hotPauseAdoptAtStartup()
	// Fair guest network sharing (vm_fairshare.go, PT_NET_FAIR_LINK_MBPS; off
	// by default): host qdiscs, then every recovered guest's TAP. AFTER
	// recoverRunningVMs (it reads vms[]) and BEFORE the poll loop boots any VM.
	fairShareStartup()
	// PT_NET_NOSPAWN (net_nospawn.go, net_dispatcher.go; off by default): stops
	// networkd-dispatcher in the background, and starts the minute's count of
	// network helper processes.
	netNoSpawnStartup()
	// 1.52. PHASE B of cross-tenant isolation: seed the per-TAP anti-spoof sets
	// from the VMs we just recovered, then arm the anti-spoof rules. This can
	// only run HERE, never in the capability check: the check runs before
	// recovery, so arming there would evaluate every already-running guest
	// against an empty set and take the whole host off the network. It also
	// self-disables whenever a bridge port is unaccounted for, so it can never
	// blackhole a VM recovery could not reach. See l2iso.go.
	ensureAntispoof()
	// Cell storage credentials are in memory and die with the process, while the
	// guests holding them do not. Without this, a restart leaves every running
	// cell on the host 403ing every storage request forever — replication stops
	// while the cell keeps serving reads and reporting healthy. AFTER
	// recoverRunningVMs, because it reads the recovered vms map.
	recoverCellS3Identities()
	// 1.525. Egress meter: install the table, adopt the counters a previous
	// agent left for the VMs just recovered, bind the ones without, and start
	// reporting (netmeter.go). AFTER recoverRunningVMs, which fills vms[].
	netMeterReconcile()
	// The runner cache relay for each recovered VM (runner_cache_relay.go).
	rcRelayReconcile()
	// 1.526. Flood guard: per-sandbox packet-rate limits, off unless a
	// PT_VM_FLOOD_* flag is set (floodguard.go).
	floodGuardStart()
	go func() { defer guard("netMeterReport"); netMeterReportLoop() }()
	go func() { defer guard("cellState"); cellStateLoop() }()
	go func() { defer guard("claimedIPs"); claimedIPsLoop() }()
	go func() {
		defer guard("ensureAntispoof")
		t := time.NewTicker(60 * time.Second)
		for range t.C {
			ensureAntispoof()
			// Peer allowlist backstop (infra/celld/PEERING.md). Grants normally
			// land within a beat, from the heartbeat below; revocations are
			// immediate, in releaseTapBindings. This is what catches everything
			// neither of those saw — a failed nft apply, an element written by a
			// previous agent build, a group that changed while the CP was
			// unreachable. Deliberately NOT inside ensureAntispoof: that
			// function returns early whenever coverage is incomplete, and a
			// disarmed anti-spoof chain must not also freeze the peer sets.
			reconcilePeerSets()
		}
	}()
	// A peer member that just booted gets its pairs now, not on the tick above
	// (wakePeerReconcileIfMember).
	go func() {
		defer guard("peerReconcileWake")
		for range peerReconcileWake {
			reconcilePeerSets()
		}
	}()
	// 1.53. Org-secrets: prove the process is safe to hold plaintext in, publish
	// the sealing identity, take one lease pass for the recovered sandboxes, and
	// start the renewal loop.
	//
	// ORDERING: must be AFTER recoverEgressPolicies (1.51) and ensureAntispoof
	// (1.52). The secrets health gate requires a proxy registry entry, a bound
	// listener, AND antispoofInstalled && l2Mode()==enforce — none of which
	// exist until those two have run, so a lease armed earlier would be
	// zeroized by its own first health check. Also before pollLoop (1.9): every
	// recovered sandbox fails closed until its first lease answer lands, and
	// commands start arriving the moment the poll loop starts.
	hydrateSecretLeases(ctx)
	// 1.55. Reconcile orphaned in-flight commands. A restart (deploy host-roll)
	// SIGKILLs any template build / archive / backup this agent was running — the
	// subprocess dies (its agent-owned stdout pipe breaks → SIGPIPE) but nothing
	// marked the host_command terminal, so the template zombies in state='building'
	// (or the sandbox in 'archiving') until the CP visibility-timeout (~100 min for
	// builds). Every marker still on disk is such an orphan → mark it 'failed' now so
	// the CP terminalizes it in seconds and the caller can retry. See command_recover.go.
	reconcileOrphanedCommands()
	// 1.555. Give back whatever the PREVIOUS agent process still holds on the CP:
	// commands it claimed and acked but never finished (a crash, or a drain that hit
	// its bound). After the markers above (those are terminal now) and before pollLoop,
	// so nothing this process claims can be mistaken for the predecessor's.
	releasePreviousAgentClaims()
	// 1.56. Reclaim stop-snap upload clones stranded by whatever killed the last
	// agent. Must run BEFORE pollLoop (1.9) — that is what makes a blanket
	// RemoveAll provably safe, since no upload of ours can be in flight yet.
	sweepSnapUploadStaging()
	// A host roll can interrupt the two-path rootfs + stop-snap publication.
	// Recover or roll it back before command polling can expose a mixed generation.
	sweepInterruptedSnapshotRestores()
	// 1.57. Deletes reaped jaildirs off the heartbeat goroutine (see jail_trash.go).
	// vms-trash is the queue; the loop's boot kick clears what a crash left behind.
	go func() { defer guard("jailTrash"); jailTrashLoop(ctx) }()
	go func() { defer guard("scratchTrash"); scratchTrashLoop() }()
	// Built whether or not PT_PLATFORM_AGENT is on: a VM booted with it on
	// another host restores here with the path in its saved config.
	go func() {
		defer guard("platformInitramfs")
		if _, err := ensurePlatformInitramfs(); err != nil {
			log.Printf("[host-agent] platform boot: initramfs: %v", err)
		}
	}()
	// 1.6. Sweep orphaned CH processes — any cloud-hypervisor not matching a
	// vmEntry we recovered above is leftover from prior runs and would slowly
	// OOM the host. Run at startup AND every 60 s so a slow leak doesn't pile
	// up between restarts.
	sweepOrphanCH()
	// A warm capture a restart cut short: its builder's CH was just killed as
	// untracked; its jail and its warm.partial/ go now (snapshot_warm.go).
	sweepWarmLeftovers()
	go func() {
		defer guard("sweepOrphanCH")
		t := time.NewTicker(60 * time.Second)
		for range t.C {
			sweepOrphanCH()
			reapLeakedGPUs()
		}
	}()
	// 1.61. A restore's CPU headroom a previous agent left on, or one whose put-back
	// failed (restore_cpu_headroom.go): settled now and every 60 s, whichever path
	// adopted the VM.
	sweepRestoreCPUHeadroom(time.Now())
	// An exec priority boost a previous agent left on (exec_priority.go): put back the same way.
	sweepExecPriority()
	// Prefault threads a previous agent left at SCHED_IDLE (prefault_sched_idle.go): once, at start.
	sweepPrefaultSchedIdle()
	go func() {
		defer guard("sweepRestoreCPUHeadroom")
		t := time.NewTicker(60 * time.Second)
		for range t.C {
			sweepRestoreCPUHeadroom(time.Now())
			sweepExecPriority()
		}
	}()
	// 1.62. Re-probe VMs that recoverRunningVMs could not reach but which are
	// provably alive. All retrying happens here, off the startup path, so the
	// boot-time recovery keeps its 2 s-per-VM budget.
	go func() {
		defer guard("pendingRecovery")
		pendingRetryLoop(ctx)
	}()
	// 1.65. Ensure the virtio-net RX-stall keepalive runs in EVERY local guest
	// (see startGuestNetKeepalive). restoreClone/restoreVM launch it for VMs we
	// boot, but this also covers spares restored before it shipped and re-launches
	// any that died. Idempotent → steady-state no-op. Boot-time + every 30s.
	ensureNetKeepalives()
	// 1.651. Bring every running guest booted before the disk-backed /tmp onto
	// it (guest_tmp.go). Restores and resumes do the same for guests that wake
	// later. Once per host-agent start: the script is idempotent, not free.
	migrateAllGuestsTmp()
	go func() {
		defer guard("guestTrimLoop")
		guestTrimLoop() // guest_trim.go
	}()
	// Every CH this agent owns runs with a high open-file limit, adopted ones
	// included, and one close to its limit anyway is reported (ch_nofile.go).
	go func() { defer guard("chFDGuard"); chFDGuardLoop() }()
	// A CH from before this start that never finished exiting is reported, never
	// touched (ch_stuck_exit.go). After recoverRunningVMs, so owned VMs are known.
	go func() {
		defer guard("chStuckExitScan")
		if n := scanStuckCHAtStart(agentOwnsSandbox, 60*time.Second); n > 0 {
			log.Printf("[ch-stuck] %d cloud-hypervisor process(es) from before this start are stuck exiting; reported, not touched", n)
		}
	}()
	go func() {
		defer guard("ensureNetKeepalives")
		t := time.NewTicker(30 * time.Second)
		for range t.C {
			ensureNetKeepalives()
		}
	}()
	// 1.652. Keep every running guest's wall clock on the host's (see
	// resyncDriftedGuestClocks). Once at start, which also corrects every guest
	// that drifted before this shipped, then hourly: ~50 ms of drift an hour,
	// so a guest stays within guestClockDriftMax.
	go func() {
		defer guard("resyncDriftedGuestClocks")
		resyncDriftedGuestClocks()
		t := time.NewTicker(time.Hour)
		for range t.C {
			resyncDriftedGuestClocks()
		}
	}()
	// 1.655. Install and self-heal the always-on metadata/link-local guard chain
	// (see egress.go). The agent is AUTHORITATIVE for this chain: the installer
	// scripts only cover the window before the agent runs and after a reboot.
	// Re-applied every 60s so it survives an operator's `nft flush ruleset`.
	//
	// FAIL-OPEN by default, deliberately: a host whose nft is broken keeps
	// serving sandboxes (unprotected, loudly logged) rather than refusing every
	// spawn fleet-wide. PT_EGRESS_GUARD_STRICT=1 inverts that and makes a
	// startup failure fatal. Availability over security, chosen explicitly.
	if err := ensureEgressGuard(); err != nil {
		log.Printf("[host-agent] ERROR egress guard not installed: %v", err)
		if os.Getenv("PT_EGRESS_GUARD_STRICT") == "1" {
			log.Fatalf("[host-agent] PT_EGRESS_GUARD_STRICT=1 and the egress guard failed to install")
		}
	}
	go func() {
		defer guard("ensureEgressGuard")
		t := time.NewTicker(60 * time.Second)
		for range t.C {
			if err := ensureEgressGuard(); err != nil {
				log.Printf("[host-agent] ERROR egress guard re-apply failed: %v", err)
			}
			// Same self-heal for the egress proxy's input rule, on the hosts
			// that have a sandbox using it. Without the rule the chain's
			// terminal `ct state new drop` swallows every redirected
			// connection and domain-filtered egress stops dead.
			reconcileProxyInput()
			// Egress meter self-heal: table, rules, and a counter per VM.
			netMeterReconcile()
			rcRelayReconcile()
			// Flood guard self-heal and over-limit log (a no-op while off).
			floodGuardReconcile()
		}
	}()
	// 1.66. Warm every snapshot-template's memory-ranges into page cache.
	// UFFD ondemand restore faults guest RAM from that file on demand; when
	// it's cold (host reboot, freshly built) the FIRST fork's working-set
	// faults hit disk and the guest crawls — measured 17s to first HTTP
	// response vs ~2.5s warm, same template. One sequential read fixes it.
	go func() {
		defer guard("warmSnapshotPageCache")
		warmSnapshotPageCache()
		// Captures asked to be densified whose copy never finished (the agent
		// restarted mid-copy): only those carry the densify marker.
		densifyAllTemplateRootfs()
	}()
	// 1.7. Sweep orphan tuntap devices — created by setupTAP but never
	// successfully claimed by CH (rootfs flock, bridge cap, OOM, …). Without
	// this they leak indefinitely and eventually saturate the 1024-port
	// bridge cap → every new spawn fails with RTNETLINK Exchange full.
	// Boot-time + every 5 min. First the TAPs a previous agent held back for a
	// burst and never tore down (teardown_yield.go), whatever their age.
	recoverHeldTeardowns()
	sweepOrphanTaps()
	go func() {
		defer guard("sweepOrphanTaps")
		t := time.NewTicker(5 * time.Minute)
		for range t.C {
			sweepOrphanTaps()
		}
	}()
	// 1.72. Reap build processes orphaned by a PREVIOUS agent incarnation. The
	// 45m/90m build ceilings are enforced by a goroutine inside THIS process, so
	// a systemd restart (deploy, roll, crash) kills the supervisor while the
	// podman child keeps running, reparented to init. Measured on prod
	// 2026-07-29: five such builds across two hosts, aged 4.0-6.3 days, each
	// holding a build slot and CPU. 32 agent restarts in the preceding 8 days.
	// The restart IS the event that creates them, so reap at boot — then every
	// 5 min so one created by a crash between deploys can't sit for days.
	// See buildorphan.go for why ppid==1 AND pt-builds.slice, never age.
	// Again for what a pass leaves to init: a killed monitor's container.
	for i := 0; i < 3 && reapOrphanedBuilds("startup") > 0; i++ {
		time.Sleep(200 * time.Millisecond)
	}
	// Before the first new build: keep podman's image store and layer staging
	// on the data volume, not the OS root. See podman_storage.go.
	ensurePodmanStorage()
	ensureRootlessBuildDirs()
	go func() {
		defer guard("reapOrphanedBuilds")
		sweepBuildStores() // here: the start does not wait for it
		t := time.NewTicker(5 * time.Minute)
		for range t.C {
			reapOrphanedBuilds("periodic")
			sweepBuildStores()
		}
	}()
	// 1.75. Runtime capability watcher. The self-test proves every boot-critical
	// capability (kvm + tun/TAP + CH/invm-agent/kernel + data root) at
	// register-time and heals it; this keeps re-proving + healing them on a
	// RUNNING host every 30s so a mid-flight rmmod / deleted /dev node / kernel
	// swap (the node-2 .119 failure mode was a RUNTIME loss of /dev/net/tun)
	// self-heals — and if it can't, self-quarantines the host out of scheduling
	// within ~30s instead of failing every user session, auto-returning to ready
	// once healed. See capabilities.go.
	go func() { defer guard("capabilityWatcher"); capabilityWatcher(ctx) }()
	// 1.8. Evict materialized template rootfs.ext4 files whose template
	// hasn't been touched in PT_TEMPLATE_EVICT_AFTER_HOURS (default 72).
	// Reclaims 256 MB - 8 GB per cold template; chunks stay local so the
	// next spawn that needs the template re-stitches in ~100 ms. Without
	// this, every host eventually ends up holding every template the
	// fleet ever materialized — significant disk waste at 10k-user scale
	// where most orgs only use 1-2 templates each. 1 h cadence is plenty
	// (the threshold is measured in days).
	go func() {
		defer guard("templateEvictSweep")
		t := time.NewTicker(1 * time.Hour)
		var lastCasGC time.Time
		for range t.C {
			sweepUnusedTemplateRootfs()
			// Delete-aware: also drop rootfs for templates the CP no longer
			// advertises as live+ready (deprecated/deleted), bypassing the 72h
			// idle window above — see disk_reclaim.go. Same S3-backed safety guard.
			evictDeprecatedTemplateRootfs()
			sweepUnusedSnapshotTemplates()
			// Build-store GC: reap leaked build scratch + prune unused podman images
			// (both accumulated unbounded and filled the OS root disk to 95%, ENOSPCing
			// every base build on 2026-07-07). Host-local, no CP coordination needed.
			// Also warns LOUD if the build disk is running low — before a build fails.
			gcBuildStore()
			checkBuildDiskHeadroom()
			// Daily CAS chunk GC: reclaim local cas-chunks that no LIVE manifest
			// references (old template versions, deleted templates) — without it
			// the store grows unbounded (observed: 148-204 GB / host before the
			// first sweep). Safe: every local chunk is S3-backed, so a wrongly
			// swept chunk just re-fetches on the next materialize/resume — never
			// data loss. casGC is fail-closed (aborts if it can't enumerate the
			// live set) + skips chunks <24h old; see gc.go.
			//
			// Every 6h, not daily. The chunk store's INFLOW is generational:
			// each stop-snapshot uploads a mostly-unique memory manifest and
			// orphans its predecessor's chunks minutes-to-hours later, at
			// 60-100 GB/h on a busy day (2026-08-22: ams-1 added 1.6M chunks /
			// ~1.5 TB in ONE day). With a DAILY sweep, dead-but-uncollected
			// inventory is a full day of churn on top of the 24h fresh-skip —
			// measured 2-4 TB standing dead against a 6.9 TB disk, marching
			// the host into the 85% pressure valve on cache weight the GC
			// would happily have freed. The sweep itself costs ~30-40s, so
			// running it 4x/day trims the standing inventory by up to 18h of
			// churn for negligible cost. The fresh-skip stays 24h — cadence
			// decides how soon ELIGIBLE chunks are collected, not eligibility.
			if s3Client != nil && time.Since(lastCasGC) > periodicCasGCInterval {
				lastCasGC = time.Now()
				if err := casGC(false); err != nil {
					log.Printf("[cas-gc] periodic run failed (retries next cycle): %v", err)
				}
			}
			// Orphan-snapshot sweep: reclaim leaked snapshots/<id> dirs whose
			// sandbox the CP authoritatively confirms is gone (safety net for
			// any sandbox.delete that never landed — a lost host_command or a
			// dir that predates the delete-time RemoveAll fix). Fail-closed on
			// any CP error; see snapshot_orphan_sweep.go for the safety proof.
			snapshotOrphanSweep()
			// Stale archive staging: reclaim archive/<id>.tar.zst left behind when
			// the agent died mid-archive (the 2026-07-21 storm left 167 GB across
			// the prod hosts). Only removes a tarball whose bytes are provably safe
			// elsewhere — see archive_staging_sweep.go, which explains why an
			// age-based cleaner here would have destroyed 16 production sandboxes.
			archiveStagingSweep()
			// Same leak, backup flavor: a roll's SIGKILL mid-backup skips the
			// staging cleanup defer (prod 2026-08-21: a 27 GB clone from a roll
			// eight days earlier). Same provably-safe-elsewhere rule.
			backupStagingSweep()
			// Everything above freed space inside the data root; a loop-backed
			// one only gives it to the disk underneath once trimmed.
			kickDataRootTrim("hourly sweep")
		}
	}()
	// Trim a loop-backed data root after reclaim and hourly (datadisk_trim.go).
	// No-op on hosts whose data root is a real block device.
	go func() { defer guard("dataRootTrim"); dataRootTrimLoop() }()
	// Disk self-heal safety valve. Every 90s, if the data disk is at/over the
	// 85% high-water mark, run an AGGRESSIVE reclaim NOW (deleted-sandbox dirs →
	// deprecated template rootfs → cas-gc, in that order) so bulk deletes free
	// disk within a couple minutes instead of waiting up to 24h for the daily
	// cas-gc — the 2026-07-21 ENOSPC never-again guarantee. No-op below the mark;
	// idempotent + self-guarded. See reclaimUnderDiskPressure in disk_reclaim.go.
	go func() {
		defer guard("diskPressureReclaim")
		t := time.NewTicker(90 * time.Second)
		for range t.C {
			reclaimUnderDiskPressure()
		}
	}()
	// Inside the data-disk reserve: drop the volume block cache and start the
	// valve now (disk_reserve.go).
	go func() { defer guard("diskReserveGuard"); reserveGuardLoop() }()
	// The steady-state twin: a stopped sandbox's pushed memory image lives on
	// this host for the CP's stopsnap.local_ttl_min (stopSnapLocalTTL once the
	// disk is at stopSnapLongTTLMaxDiskPct) and is then dropped, so the disk settles
	// at an equilibrium instead of walking to the 85% line (stopsnap_evict.go).
	go func() { defer guard("stopSnapSweep"); stopSnapSweepLoop() }()
	// Bound every VM's ch.log (chlog.go).
	go func() { defer guard("chLogCap"); chLogCapLoop(ctx) }()
	// Fallback chmod for vsock.sock — the primary path is the per-spawn
	// goroutine inside startVM (100×20 ms = 2 s of polling). This catches
	// the rare cases where CH took longer than 2 s to bind (heavy host load)
	// OR where the socket got recreated by a snapshot restore. Every 30 s
	// is plenty for "stragglers"; the previous 2 s interval was scanning
	// every VM directory 30×/min for nothing.
	go func() {
		defer guard("vsockSockChmod")
		t := time.NewTicker(30 * time.Second)
		for range t.C {
			entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
			if err != nil {
				continue
			}
			for _, e := range entries {
				if !e.IsDir() || !strings.HasPrefix(e.Name(), "sbx_") {
					continue
				}
				p := filepath.Join(dataRoot, "vms", e.Name(), "vsock.sock")
				st, err := os.Stat(p)
				if err != nil {
					continue
				}
				if st.Mode().Perm() != 0o660 {
					openVsockSock(p)
				}
			}
		}
	}()

	// 2. Vsock-RPC HTTPS proxy. Lets a control plane on a different machine
	//    reach the per-sandbox vsock socket (which is a unix path on THIS
	//    host). Set PT_VSOCK_RPC_LISTEN=:18048 to enable; an unset value
	//    keeps the same-box deployment (control plane dials unix socket
	//    directly via the chmod-0666'd path). Defence in depth:
	//      - this listener should be reachable only from the CP IP (nft +
	//        Scaleway security group),
	//      - TLS with a pinned self-signed cert (PT_VSOCK_RPC_TLS_CERT /
	//        _KEY) terminates here,
	//      - Bearer ADMIN_TOKEN required per request,
	//      - URL is scoped to a single sandboxId; the proxy refuses anything
	//        that doesn't have a matching local vsock socket.
	if addr := os.Getenv("PT_VSOCK_RPC_LISTEN"); addr != "" {
		go func() { defer guard("vsockRPCProxy"); startVsockRPCProxy(addr) }()
	}

	// 3. Background chunk pre-warmer. Pulls chunks for region-matched
	// chunked templates this host hasn't materialized, so the next cold
	// spawn hits the chunks-cached materialize fast-path. CP feeds it
	// targets via the heartbeat response (`warm` field).
	if casWarm != nil {
		go func() { defer guard("casWarmer"); casWarm.Run(ctx) }()
	}

	// 4. Heartbeat loop, and the inventory scans it reports (off its path).
	go func() { defer guard("presenceRefresh"); presenceRefreshLoop(ctx) }()
	go func() { defer guard("heartbeat"); heartbeatLoop(ctx) }()

	// Freeze in-flight template builds while any guest is in its cold-boot window
	// so uncapped buildah I/O can't starve the boot's virtio-blk reads (the
	// new-project first-session failure, 2026-07-08). See buildio.go.
	go func() { defer guard("buildPauseWatcher"); runBuildPauseWatcher() }()
	go func() { defer guard("buildVMCheck"); keepBuildVMChecked(ctx) }()

	// 5. Command poll loop
	go func() {
		defer guard("egressPolicyCommands")
		serialHostCommandLoop(ctx, egressPolicyCommandQueue, func(c hostCommand) {
			executeHostCommand(ctx, c)
		})
	}()
	pollLoop(ctx)
	// When the host itself is going down, every hot pause is spilled before
	// the agent goes (hot_pause.go): a paused VM's memory is nowhere else, and
	// the VM scopes stop only after this agent. Counted in flight, so the
	// drain below waits for them. A plain restart (a roll) spills nothing: the
	// next agent adopts the paused VMs.
	hotSpillAllIfSystemStopping()
	drainInFlightCommands(inflightDrainTimeout)
	// Deleted VMs' TAPs and addresses a burst held back (teardown_yield.go).
	flushDeferredTeardowns("shutdown", 15*time.Second)
}

// ───────────────────────── Control plane RPC ─────────────────────────

// runSelfTestAndMarkReady performs the minimum checks that prove this host
// can actually launch sandboxes, then POSTs /state {state:'ready'} so the
// scheduler starts placing sandboxes here. If any check fails we return
// an error — the caller logs it and we stay in 'verifying' state until
// the next host-agent restart.
//
// We deliberately do NOT spawn a probe sandbox — that involves network
// setup, bridge attach, and DB rows that would need cleanup. The checks
// below cover the failure modes that would have left a real sandbox
// stuck in 'provisioning' (broken binary, missing kvm, unwritable disk).
// First-real-spawn validates the rest of the path.
func runSelfTestAndMarkReady() error {
	// Runtime-critical capabilities (device nodes + kernel modules + core
	// binaries every sandbox boot depends on, ALL of which can vanish at
	// runtime): /dev/kvm, /dev/net/tun + a real TAP create, data root writable,
	// cloud-hypervisor, invm-agent, guest vmlinux. This is the SINGLE
	// capability authority — it heals what's healable (modprobe + mknod) before
	// judging, and the SAME function runs on a 30s runtime ticker (capabilityWatcher)
	// so a host that loses TAP/kvm mid-flight self-quarantines instead of failing
	// every session. The old inline checks here SKIPPED the network path ("first-
	// real-spawn validates the rest") — the exact blind spot that let the TAP-less
	// node-2 (.119) keep serving traffic. See capabilities.go.
	if err := verifyRuntimeCapabilities(); err != nil {
		return err
	}
	// invm-agent must be statically linked. A glibc-dynamic binary fails at exec
	// time inside the alpine/musl rootfs with "not found" (no /lib64/ld-linux-
	// x86-64.so.2), pt-init panics as PID 1, the kernel panics. From outside this
	// looks identical to the 15-s vsock timeout. This is a build property of the
	// staged binary (not a runtime-droppable device), so it stays a startup-only
	// check here, next to verifyRuntimeCapabilities' invm-agent presence check.
	invm := filepath.Join(dataRoot, "builds", "invm-agent")
	if out, err := exec.Command("file", invm).CombinedOutput(); err == nil &&
		strings.Contains(string(out), "dynamically linked") {
		return fmt.Errorf("invm-agent at %s is dynamically linked — must be CGO_ENABLED=0 static build", invm)
	}
	// (guest kernel vmlinux presence is verified inside verifyRuntimeCapabilities
	// above — every spawn boots it, so it belongs in the runtime authority.)
	//
	// The remaining checks are BUILD-path prerequisites (they cause template
	// BUILD failures, not per-spawn boot failures) so they stay startup-only —
	// re-probing podman/apt on a 30s ticker would be wasteful and none of them
	// vanish the way a device node does.
	//
	// 7. Template builder script reachable. host-agent's buildTemplateFromImage
	// stats /opt/platinum/infra/scripts/template-from-docker.sh (and a couple
	// of fallbacks). Without it every inline-image spawn fails to produce a
	// rootfs and the user sees "template build failed".
	builderCandidates := []string{
		os.Getenv("PT_TEMPLATE_BUILDER"),
		"/opt/platinum/infra/scripts/template-from-docker.sh",
		"/home/ubuntu/platinum/infra/scripts/template-from-docker.sh",
	}
	var builderOk bool
	for _, p := range builderCandidates {
		if p == "" {
			continue
		}
		if _, err := os.Stat(p); err == nil {
			builderOk = true
			break
		}
	}
	if !builderOk {
		return fmt.Errorf("template-from-docker.sh not found at /opt/platinum/infra/scripts/ or $PT_TEMPLATE_BUILDER — install bundle incomplete")
	}
	// 8. podman runnable. Used by template-from-docker.sh to pull + extract
	// the OCI image. apt-installed via 01-bootstrap.sh on every fresh host.
	if out, err := exec.Command("podman", "--version").CombinedOutput(); err != nil {
		return fmt.Errorf("podman not runnable: %w (output: %s) — needed by template build", err, strings.TrimSpace(string(out)))
	}
	// 9. zstd OR unzstd runnable. template-from-docker.sh uses it to
	// decompress the host's `.ko.zst` kernel modules into plain `.ko`
	// before mkfs.ext4. Without it the rootfs ships `.ko.zst` files,
	// pt-init's `insmod` of vsock.ko silently fails, invm-agent never
	// binds AF_VSOCK, and every first-spawn dies with "in-VM agent didn't
	// respond within 15s". Burned a half-day on this on em-sharp-banzai.
	if _, err1 := exec.LookPath("zstd"); err1 != nil {
		if _, err2 := exec.LookPath("unzstd"); err2 != nil {
			return fmt.Errorf("neither zstd nor unzstd is on PATH — guest kernel modules would ship compressed and vsock wouldn't load (`apt-get install -y zstd`)")
		}
	}
	// 10. GUEST kernel modules present + complete in the CANONICAL dir
	// (_kernel/modules/<guest-kver>). This is the load-bearing check for the
	// kernel-drift brick class: template-from-docker.sh copies vsock + virtio +
	// virtiofs for the kernel the GUEST boots (derived from the pinned vmlinux),
	// NOT the host's running kernel. Keying the old check off /lib/modules/
	// $(uname -r) validated the WRONG kernel — a host that drifted (running
	// 6.8.0-124, guest 6.8.0-88) passed this check while /lib/modules/6.8.0-88
	// was an autoremove-stripped stub with no vsock.ko, and every build bricked.
	//
	// SELF-HEAL: instead of merely erroring, repair the canonical dir on boot
	// (stage from an on-host tree, else apt-get linux-modules-<guest-kver>).
	// Drift is corrected before the scheduler ever hands this host a build. Only
	// if repair is genuinely impossible do we refuse to go ready — a loud
	// register-time failure the operator sees in the dashboard, never a host
	// that silently fails every build days later. See guestkmod.go.
	vmlinux := filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")
	if guestKver, gerr := guestKverFromVmlinux(vmlinux); gerr == nil {
		modulesBase := filepath.Join(dataRoot, "templates", "_kernel", "modules")
		if healed, herr := ensureGuestModules(guestKver, modulesBase); herr != nil {
			return fmt.Errorf("guest kernel modules for %s unavailable and self-heal failed: %w", guestKver, herr)
		} else if healed {
			log.Printf("[host-agent] self-test: self-healed guest-kmod canonical dir for guest kver %s (host runs %s)", guestKver, strings.TrimSpace(func() string { o, _ := exec.Command("uname", "-r").Output(); return string(o) }()))
		}
		// The module disk is optional: without an image, VMs boot as before.
		if img, err := ensureGuestKmodImage(guestKver); err != nil {
			log.Printf("[host-agent] self-test: no guest module disk for %s: %v", guestKver, err)
		} else {
			log.Printf("[host-agent] self-test: guest module disk %s (attached: %v)", img, guestKmodDiskSpec() != "")
		}
	} else {
		// vmlinux unreadable is already fatal at check #6 above; if we somehow
		// reach here, don't wedge readiness on kver introspection.
		log.Printf("[host-agent] self-test: skipping guest-kmod check — could not read guest kver: %v", gerr)
	}

	// All checks passed — flip state → ready. The state endpoint requires
	// admin; our host api key carries 'host:*' scope which authenticate()
	// upgrades to admin role.
	body := map[string]any{"state": "ready"}
	var resp any
	if err := postJSON("/internal/hosts/"+hostID+"/state", body, &resp); err != nil {
		return fmt.Errorf("POST /state ready: %w", err)
	}
	log.Printf("[host-agent] self-test passed (kvm + tap + data + cloud-hypervisor + invm-agent + kernel + builder + podman + zstd + host modules) → state=ready")
	return nil
}

func register() (string, error) {
	cpu, ram, disk := hostCapacity()
	ram -= gpuScrubReserveMb() + buildVMReserveMb()
	body := map[string]any{
		"id":              hostID,
		"region":          region,
		"zone":            zone,
		"publicIp":        publicIP,
		"internalIp":      internalIP,
		"cpuTotal":        cpu,
		"ramTotalMb":      ram,
		"diskTotalGb":     disk,
		"gpuTotal":        gpuCapacity(),
		"agentVersion":    agentVersion,
		"agentInstanceId": agentInstanceID,
		"family":          hostFamily,
		// The staged guest kernel (guestkernel_report.go). Placement only puts a
		// template on a host whose guest kernel matches the one it was built with.
		"guestKernel": reportedGuestKernel(),
		// Org-secret DELIVERY wire version — see secretsWireVersion in
		// secretlease.go for why this is separate from netPolicyV below, and
		// why it is 0 here on a cold boot (register runs before
		// hydrateSecretLeases, so the datapath is not up yet; the heartbeat
		// raises it within 5 s).
		//
		// Sent even when 0, and top-level rather than inside `metadata`,
		// because the control plane REPLACES hosts.secret_policy_v from it
		// while it MERGES metadata. A rolled-back agent has to be able to lose
		// the capability, and a merged key never falls.
		"secretsV": secretsCapability(),
		// CAS quarantine READER contract — see cas.TrashWireVersion. Top-level
		// and sent unconditionally for the same reason secretsV is: the control
		// plane REPLACES hosts.cas_trash_v from it, so a rolled-back agent has
		// to be able to lose the capability, and a merged metadata key never
		// falls. Unlike secretsV this is a build constant, not a runtime probe:
		// the fallback is a code path with nothing to arm, so it is already
		// true at register.
		"casTrashV": cas.TrashWireVersion,
		// Unarchive READER contract — see UnarchiveRefsWireVersion. Top-level and
		// unconditional for the same reason as casTrashV: the control plane
		// REPLACES hosts.unarchive_refs_v from it, so a rolled-back agent has to
		// be able to LOSE the capability. A merged metadata key never falls, and a
		// tarball reaper reading a stale capability deletes the only copy.
		"unarchiveRefsV": UnarchiveRefsWireVersion,
		"metadata": map[string]any{
			"dataRoot": dataRoot, "gpus": gpuReport(), "cpuModel": hostCpuModel,
			// Network-policy wire version this agent enforces. The control plane
			// refuses to place a sandbox carrying a v2 policy (domain rules or a
			// request transform) on a host that does not advertise it.
			//
			// Without this, a rolling deploy fails OPEN in the worst possible
			// way: an agent that predates the feature ignores the `egress` field
			// in a create payload entirely, so the sandbox boots with no policy
			// while the control plane records — and reports — a restrictive one.
			// Caught by a real cross-host e2e, where the second dev host had not
			// been rolled yet.
			"netPolicyV": netPolicyVersion,
			// The control plane hands this host at most this many builds at
			// once (hostCommandClaim.ts) and keeps the rest pending, where
			// they can still move to an idle host.
			"buildSlots": cap(buildGate),
			// sandbox.resize_live (live_resize.go). A merged key is fine here,
			// unlike secretsV: a rolled-back agent answers the op with "unknown
			// op" and the control plane falls back to the stopped-box path.
			"liveResizeV":    liveResizeWireVersion,
			"liveResizeBoot": liveResizeMode(),
			// sandbox.grow_disk of a root-volume sandbox (disk_grow.go
			// growRootDisk). Without it the control plane does not ask: an
			// older agent refuses the op for a root disk outright.
			"rootDiskGrowV": rootDiskGrowWireVersion,
			// Burst VMs (cpu_burst.go): the control plane bakes a burst capture
			// on, and restores one with cpuMax to, only a host that says so. The
			// control plane drops the key at every register, so an agent rolled
			// back below it stops being sent burst captures.
			"cpuBurstV": cpuBurstWireVersion,
			// sandbox.clone of a disk-only snapshot boots at the command's ramMb
			// (restoreVM diskRamMb): the control plane books a copy of a burst
			// RAM sandbox at the RAM it asked for only on a host that says so,
			// and drops the key at every register, as cpuBurstV.
			"diskCloneRamV": diskCloneRamWireVersion,
			// Builds of apps that have no Dockerfile (build_railpack.go). Dropped by
			// the control plane at every register, as cpuBurstV.
			"railpackV": railpackCapability(),
			// A build with a store of its own (build_store.go).
			"ownStoreV": ownStoreCapability(),
			// An image pulled with a login (registry_login.go).
			"registryLoginV": registryLoginCapability(),
			// A repository's token, asked for when the build starts (repo_token.go).
			"repoTokenV": repoTokenWireVersion,
		},
	}
	if buildInVM() {
		// Its builds run in VMs (build_vm_room.go), or, at 0, would. The control plane
		// drops the key at every register as well, and sends the builds of a region with
		// such a host to no other (buildVmHosts.ts).
		// Here it is 0 until a VM was tried; the heartbeat says when it can.
		body["metadata"].(map[string]any)["vmBuildV"] = buildVMCapability()
	}
	// Provider provenance — populated by host-install.sh from the cloud
	// provider that booted this host. Empty for manually-deployed hosts, in
	// which case the CP just stores empty strings and the host shows up as
	// 'provider=' in admin views (no FK link to cloud_providers).
	if v := os.Getenv("PROVIDER"); v != "" {
		body["provider"] = v
	}
	if v := os.Getenv("PROVIDER_INSTANCE_ID"); v != "" {
		body["providerInstanceId"] = v
	}
	if v := os.Getenv("PROVIDER_REGION"); v != "" {
		body["providerRegion"] = v
	}
	if v := os.Getenv("PROVIDER_ID"); v != "" {
		body["providerId"] = v
	}
	if hostID == "" {
		delete(body, "id")
	}
	var resp struct {
		ID     string `json:"id"`
		ApiKey string `json:"api_key"` // returned only on bootstrap-token-authed registers
	}
	if err := postInitialRegisterWithBootstrapFallback(body, &resp); err != nil {
		return "", err
	}
	// Swap in the long-lived key for every subsequent request. The bootstrap
	// token we used to call /register has just been marked usedAt and would
	// 401 on the next /commands/poll. Persist + adopt the new key.
	if resp.ApiKey != "" {
		adminToken = resp.ApiKey
		saveHostKey(resp.ApiKey)
		hostKeyAdoptedThisProcess = true
		log.Printf("[host-agent] received + stored long-lived host api key (replacing one-shot bootstrap token)")
	}
	return resp.ID, nil
}

// republishVsockCert re-POSTs this host's :18048 TLS cert to the CP, authed with
// our own host key, so the CP trusts it. The one-command installer already POSTs
// it once (bootstrap-authed) before reboot; this is the SELF-HEAL path — if that
// POST failed (CP briefly unreachable, etc.) the host would otherwise be
// permanently unschedulable with no automatic recovery. The CP endpoint dedups +
// reloads its trust bundle live, so re-running every boot is idempotent + cheap.
// Best-effort: never blocks or fails startup.
func republishVsockCert() {
	certFile := os.Getenv("PT_VSOCK_RPC_TLS_CERT")
	if certFile == "" || hostID == "" {
		return // single-box (no :18048 proxy) or not yet registered
	}
	pem, err := os.ReadFile(certFile)
	if err != nil {
		log.Printf("[host-agent] vsock cert republish: read %s: %v", certFile, err)
		return
	}
	req, err := http.NewRequest("POST", cpURL+"/internal/hosts/"+hostID+"/vsock-cert", bytes.NewReader(pem))
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	req.Header.Set("Content-Type", "application/x-pem-file")
	resp, err := (&http.Client{Transport: cpTransport, Timeout: 10 * time.Second}).Do(req)
	if err != nil {
		log.Printf("[host-agent] vsock cert republish: %v (host may stay unschedulable until CP trusts the cert)", err)
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		log.Printf("[host-agent] vsock cert republished to CP — trusted")
	} else {
		b, _ := io.ReadAll(resp.Body)
		log.Printf("[host-agent] vsock cert republish: CP returned %d: %s", resp.StatusCode, string(b))
	}
}

// heartbeatFailureState rate-limits the heartbeat-failure log: one line when
// the failure starts, then at most one a minute while it persists.
var heartbeatFailureState struct {
	sync.Mutex
	reason string
	last   time.Time
}

func noteHeartbeatPostFailure(err error) {
	reason := err.Error()
	heartbeatFailureState.Lock()
	defer heartbeatFailureState.Unlock()
	if reason == heartbeatFailureState.reason && time.Since(heartbeatFailureState.last) < time.Minute {
		return
	}
	heartbeatFailureState.reason, heartbeatFailureState.last = reason, time.Now()
	log.Printf("[host-agent] heartbeat POST failed (the control plane will age this host out to `lost`): %v", err)
}

func heartbeatLoop(ctx context.Context) {
	t := time.NewTicker(5 * time.Second)
	defer t.Stop()
	// Disk jaildirs are enumerated every 6th heartbeat (30 s) — reading the
	// vms dir + sending an array of N IDs every 5 s is wasteful when the
	// orphans accumulate over hours.
	tick := 0
	// Prime the CPU-delta calc; first heartbeat's cpu_used_pct will be 0.
	primeCPUStat()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-heartbeatWake:
			// A cell's state change, delivered now (beatEarlyForCell).
		}
		tick++
		buildStart := time.Now()
		// The VMs this beat's per-sandbox probes walk. NOT the owned set the
		// beat reports: that is captured again right before the POST,
		// because the probes can take longer than the control plane's 60 s
		// phantom window and a VM created meanwhile must not read as absent.
		owned, _ := ownedSandboxSnapshot()
		body := map[string]any{"agentInstanceId": agentInstanceID}
		// A successful heartbeat is the CP's authoritative receipt for an
		// in-place agent roll. Register only runs on process bootstrap, so
		// without this the database could keep reporting an older candidate
		// even while the new binary is serving mounts.
		body["agentVersion"] = agentVersion
		// The commands this process holds: one the control plane still
		// has in progress here and this list lacks died with an earlier
		// process (failCommandsOfDeadAgent in api/hosts.ts).
		held := []string{} // never null: an older control plane refuses a null list
		inflightCmds.Range(func(k, _ any) bool {
			if id, ok := k.(string); ok && len(held) < 2000 {
				held = append(held, id)
			}
			return true
		})
		body["heldCommands"] = held
		// Sandboxes whose cloud-hypervisor survived SIGKILL and is still alive
		// (wedged_vmm.go). Every beat, empty included, so the CP clears a box as
		// soon as its VMM is gone; /start relocates or refuses a listed box
		// instead of sending it a start this host can never complete.
		body["wedgedSandboxes"] = wedgedSandboxIDs()
		// A host with GPUs: what can be scheduled now, so a device that could
		// not be reset leaves the capacity within a beat (gpu.go).
		if gpus := gpuReport(); gpus != nil {
			body["gpuTotal"], body["gpus"] = gpuCapacity(), gpus
		}
		// Every CH that has not finished exiting a minute after it was killed
		// (ch_stuck_exit.go), with what it waits on. Only when there is one.
		if stuck := chStuckExitsReport(); len(stuck) > 0 && !chStuckExitsRefused.Load() {
			body["chStuckExits"] = stuck
		}
		// Observed data-disk capacity. hosts.disk_allocated_gb is what the
		// scheduler handed out; this is what the filesystem actually reports
		// after templates, CAS chunks and guest writes. Omitted entirely when
		// it cannot be measured, so the control plane sees stale/absent
		// telemetry and fails closed.
		if freeGiB, totalGiB, ok := dataDiskGiB(); ok {
			// The volume block cache may still grow to its limit on this
			// disk; that headroom is not free for placement.
			body["dataDiskFreeGb"] = max(freeGiB-volDiskReserveBytes()/(1<<30), 0)
			body["dataDiskTotalGb"] = totalGiB
		}
		// Stamp the snapshot-compatibility family on every heartbeat. The
		// register-time field is the canonical source on bootstrap; this
		// line is the "in-place upgrade" path — a host that registered
		// before family existed will populate hosts.family on its next
		// heartbeat without operator action. Cheap (one short string).
		if hostFamily != "" {
			body["family"] = hostFamily
		}
		// Every beat, so a re-staged guest kernel reaches placement within
		// one beat. Omitted when unreadable: the CP reads absent as unknown.
		if gk := reportedGuestKernel(); gk != "" {
			body["guestKernel"] = gk
		}
		// In-place upgrade path for the CPU-model migration key (same
		// rationale as family above): a host that registered before this
		// field existed populates hosts.metadata.cpuModel on its next tick.
		if hostCpuModel != "" {
			body["cpuModel"] = hostCpuModel
		}
		// What a memory snapshot taken here needs from its restore host, and
		// the kernel that decides it (cpu_features.go). Omitted when unknown.
		if f := hostCPUFeatures(); len(f) > 0 {
			body["cpuFeatures"] = f
		}
		if rel := hostKernelRelease(); rel != "" {
			body["kernelRelease"] = rel
		}
		// Whether this host's CH skips snapshot holes on prefault (see
		// chHasHoleAwarePrefault). Every beat, so a replaced binary shows
		// after the agent restarts, and the fleet view shows which hosts lag.
		body["chPrefaultHoleAware"] = chHasHoleAwarePrefault()
		// Whether this host can hit the UFFD-close livelock (uffd_livelock.go):
		// "" when not, else why. The fleet view shows which hosts still need
		// the patched CH or the kernel upgrade.
		body["chUffdLivelockExposure"] = uffdLivelockExposure(chHasHoleAwarePrefault(), chHasUffdUnregister(), hostKernelRelease())
		// Advertise S3/CAS capability so the migration path knows whether
		// the cross-host fast-resume CAS pull is available on this host.
		// Without this, the CP can't tell if `sandbox.fetch_snap` would
		// succeed on a target and would have to attempt + observe failure
		// every time — wasted round-trip. True iff s3Client AND casMat
		// are both non-nil (both are set together in main() when the
		// PT_S3_* env vars are populated).
		body["s3Configured"] = s3CapabilityForBeat(s3Client != nil, casMat != nil, s3Readable.Load())
		body["peering"] = peerStatsSnapshot()
		body["guestIPv6"] = guestIP6Snapshot()
		body["guestInput"] = guestInputSnapshot()
		if buildInVM() {
			body["vmBuildV"] = buildVMCapability()
		}
		// Flood guard: on or off, and whether drop mode really drops (only for
		// sources anti-spoof pins) or is log-only, and why (floodguard.go).
		body["floodGuard"] = floodStatusSnapshot()
		// Aggregate counters only: no endpoint, token path, certificate path,
		// object key, tenant, or hash is ever placed in heartbeat metadata.
		// Field absence means the optional cache is disabled.
		if regionalCacheClient != nil {
			m := regionalCacheClient.Snapshot()
			body["regionalCache"] = map[string]uint64{
				"hits": m.Hits, "misses": m.Misses, "errors": m.Errors,
				"circuitSkips": m.CircuitSkips, "bytesRead": m.BytesRead,
				"fillsQueued": m.FillsQueued, "fillsStored": m.FillsStored,
				"fillsCoalesced": m.FillsCoalesced,
				"fillsDropped":   m.FillsDropped, "fillErrors": m.FillErrors,
				"fillsSuppressed": m.FillsSuppressed,
				"corruptions":     m.Corruptions, "slowResponses": m.SlowResponses,
				"runnerUpHits": m.RunnerUpHits, "readRepairs": m.ReadRepairs,
				"fillsRedirected": m.FillsRedirected,
				"secondCopies":    m.SecondCopies, "secondCopyErrors": m.SecondCopyErrors,
			}
		}
		// Org-secret DELIVERY capability. Every beat, because this is the
		// one advertisement that must be able to go DOWN: the CP writes
		// hosts.secret_policy_v from it verbatim (absent ⇒ 0), so a host
		// that loses the datapath — rolled back binary, or a restart where
		// boot hardening now fails — stops attracting credential-bearing
		// sandboxes within one beat instead of keeping a latched value that
		// no longer describes it. One small int; sent unconditionally so
		// that "the field is missing" only ever means "the agent predates
		// it", never "this beat happened to omit it".
		advertisedSecretsV := secretsCapability()
		body["secretsV"] = advertisedSecretsV
		// Quarantine-reader contract, on every beat and unconditionally.
		// The CP writes hosts.cas_trash_v from this field with absent ⇒ 0,
		// so a beat that omitted it would retract the capability and stall
		// the fleet's chunk sweep until the next one that carried it.
		body["casTrashV"] = cas.TrashWireVersion
		// Unarchive-reader contract, on every beat and unconditionally, for the
		// reason above it: the CP writes hosts.unarchive_refs_v with absent => 0,
		// so a beat that omitted it would retract the capability and stall the
		// tarball reaper until the next beat that carried it.
		body["unarchiveRefsV"] = UnarchiveRefsWireVersion
		// Volumes: unconditional, a missing field reads as 0 (same discipline
		// as casTrashV). The CP places mounts and gateways only on volV>=1
		// hosts whose fingerprint matches the volume's storage.
		volBeatFields(body)
		body["snapRepushV"] = snapRepushWireVersion // sandbox.push_snap is served (snappush_repush.go)
		body["staleReapV"] = staleReapWireVersion   // recovery_pending.go
		// Which executors this host can run, for the CP's placement gate.
		// Unconditional, same discipline as secretsV and casTrashV above: a
		// field that is sometimes present would make "absent" ambiguous
		// between "old agent" and "this beat omitted it", and the CP reads
		// absent as "microVM", so the ambiguity would be silent.
		body["runnerKinds"] = advertisedRunnerKinds()
		// Same idea for the OTHER cross-host path: whether this host can ssh
		// to a peer, which is what the rsync transfer fallback needs. The
		// agent has no peer list to probe unprompted, so this reports the
		// LAST real probe (taken on the first transfer to a given target).
		// During the 2026-07-21 incident this was false on every prod host
		// (root login disallowed) and nobody found out until 684 transfers
		// had failed; now the first failure publishes the fact to the fleet
		// instead of only to a log line.
		if ok, known := lastSSHProbe(); known {
			body["transferSsh"] = ok
		}
		// Actual host CPU% over the last heartbeat interval — cheap (~50 µs
		// to read /proc/stat) and gives the CP a number it can alert on
		// without needing per-host Prometheus scraping. Sent every tick
		// because it's tiny (one int) and rapidly-changing.
		if pct, steal, loadAvg, ok := readCPUUsedAndStealPct(); ok {
			body["cpuUsedPct"] = pct
			body["cpuStealPct"] = steal
			body["loadAvg1"] = loadAvg
		}
		// I/O pressure, same cadence and same reason as cpuUsedPct above:
		// one number, so the CP can NAME a host's state instead of
		// inferring it. Omitted (never zero) when /proc/pressure/io is
		// unreadable — see readIOPressure.
		if psi, ok := readIOPressure(); ok {
			body["ioPressurePct"] = psi
		}
		// The RAM analogue, and for the same reason cpuUsedPct exists: it is
		// the only signal that distinguishes "sold a lot of tickets"
		// (ram_allocated vs ramAllocRatio) from "passengers actually flying".
		// Same tick cadence and same cost — one float, one /proc read.
		// Absent, never 0, when it can't be measured (see memUsedPctFrom).
		// The CP reads it as metadata.mem_used_pct in hostHealthGate().
		if pct, ok := readMemUsedPct(); ok {
			body["memUsedPct"] = pct
		}
		// The VM slice measured against ITS OWN limit (see vmSliceMemPctFrom). The
		// host number above also carries hugetlb, host services and the kernel, so it
		// reaches the CP's refuse line only after pt-vms.slice is already past
		// MemoryHigh, where every tenant stalls. Omitted when unmeasurable.
		if pct, ok := readVMSliceMemPct(); ok {
			body["vmSliceMemPct"] = pct
		}
		if tick%6 == 0 {
			// diskJailDirs is filled at send time, against the same owned
			// set the beat reports.
			// Template-presence snapshot for placement and the admin
			// dashboard's topology view. Read from presenceRefreshLoop's
			// latest scan, never scanned here: the chunk cache it reports
			// on holds millions of files. Sent under `templatePresence` to
			// keep the top-level heartbeat shape untouched for older CPs.
			if p := latestPresence.Load(); p != nil {
				body["templatePresence"] = *p
			}
			// Per-VM cgroup isolation state. Near-immutable, so it rides the
			// 30s branch. everDegraded/uncappedVMs are sticky: scopes are
			// assigned at spawn and never re-parented, so a VM launched while
			// the slice was missing stays uncapped for its whole life.
			// A CP that never sees this key must treat it as UNKNOWN, never
			// as degraded (older agents send nothing).
			lm, everDegraded, uncapped := currentLaunchMode()
			body["cgroupIsolation"] = map[string]any{
				"vmSlice":      lm.VMSlice,
				"buildSlice":   lm.BuildSlice,
				"reason":       lm.Reason,
				"everDegraded": everDegraded,
				"uncappedVMs":  uncapped,
			}
			// /dev POPULATION. One readdir; reported so the CP can cordon a
			// host whose device tree has decayed.
			//
			// PROD 2026-08-06, node-4: /dev fell to TEN entries against 216 on
			// its two healthy rack-mates. podman lost /dev/null mid-build
			// ("open /dev/null: no such file or directory"), a customer's
			// template build produced no output for 45 minutes and was
			// terminalized, and systemctl failed so the host silently lost its
			// cgroup isolation (vmSlice true→false). It kept serving and kept
			// taking new work throughout.
			//
			// The existing capability guard could not see it: it probes TAP and
			// kvm, and BOTH of those nodes get recreated on demand — /dev/null,
			// /dev/kvm and /dev/net/tun all carried timestamps from minutes
			// earlier. So the guard passed on a host that was 95% gone. The
			// COUNT is what discriminates, and it is nearly free to collect.
			//
			// What empties /dev was found on the same host, 2026-10-21: a
			// SIGKILLed template build leaked a bind of /dev under build-tmp,
			// and the build-scratch reaper's os.RemoveAll deleted through it
			// (nocross.go).
			//
			// Reported raw, with no threshold here: the CP decides, so the
			// judgement can be tuned without rolling the fleet. A CP that never
			// sees this key must treat it as UNKNOWN, never as degraded.
			if ents, err := os.ReadDir("/dev"); err == nil {
				body["devEntries"] = len(ents)
			}
			// Snapshot-template inventory for the warm-pool provisioner.
			// Without this, the CP can't tell whether a host has built
			// e.g. warm-base-256 yet — it would enqueue restore_clone on
			// any candidate, causing failed-start when the snapshot
			// isn't there. From presenceRefreshLoop's latest scan.
			if st := latestSnapTemplates.Load(); st != nil {
				body["snapshotTemplates"] = *st
			}
			// Where this host's CAS chunks came from (L1 / L2 / S3 / trash)
			// plus L2 request outcomes, cumulative since the agent started.
			// The CP diffs consecutive beats into hourly rows, using
			// agentInstanceId to spot a restart, so a dropped beat loses
			// nothing. Separate from `regionalCache` above: that is the L2
			// client's own view (no L1/S3 split, no timeout split).
			// Absent when S3 is off — no data, never zero.
			if casMat != nil {
				body["casTierTotals"] = cas.TierTotalsSnapshot()
			}
		}
		// Storage panel from presenceRefreshLoop's latest scan, with total
		// and free from one statfs on every beat: the CP's placement gate
		// and disk cordon read them, and a 5-minute-old reading let a
		// filling host keep taking sandboxes.
		if du := heartbeatDiskUsage(); du != nil {
			body["diskUsage"] = *du
		}
		// Per-sandbox in-VM rootfs % (statfs over vsock). Sampled every
		// 6th tick (~30 s) so the CP can detect a guest going ENOSPC well
		// before in-VM SQLite/log writers start failing. Cheap (one
		// vsock RPC per running VM, single statfs syscall on the other
		// side) but we still cap concurrency to avoid hammering CH's
		// vsock buffer when a host has hundreds of VMs.
		vmDiskEveryN := 6
		if v := os.Getenv("PT_VM_DISK_TICKS"); v != "" {
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				vmDiskEveryN = n
			}
		}
		if tick%vmDiskEveryN == 0 && len(owned) > 0 {
			type sbxDiskEntry struct {
				SandboxID  string `json:"sandboxId"`
				TotalBytes int64  `json:"totalBytes"`
				AvailBytes int64  `json:"availBytes"`
				UsedPct    int    `json:"usedPct"`
			}
			// Per-sandbox guest-agent liveness (advisory). The disk RPC below is a
			// vsock round-trip to the in-VM agent, so its success IS a liveness probe
			// — reuse it. Closes the "state=running but exec→504, agent dead" blind
			// spot: the CP exposes agent_ready so a wedged guest is visible. Fail-open
			// — NEVER used to flip state (a transient 2s vsock miss must not kill a VM).
			type sbxAgentEntry struct {
				SandboxID     string `json:"sandboxId"`
				Ready         bool   `json:"ready"`
				RuntimeReady  *bool  `json:"runtimeReady,omitempty"`
				RuntimeReason string `json:"runtimeReason,omitempty"`
			}
			type sbxProbe struct {
				disk  *sbxDiskEntry
				agent sbxAgentEntry
			}
			const concurrency = 8
			sem := make(chan struct{}, concurrency)
			results := make(chan sbxProbe, len(owned))
			var wg sync.WaitGroup
			for _, sid := range owned {
				wg.Add(1)
				sem <- struct{}{}
				go func(id string) {
					defer wg.Done()
					defer func() { <-sem }()
					// A hot-paused guest cannot answer, and a miss recorded now
					// would make the stop that ends its pause read it as hung
					// (guest_liveness.go). Not probed, not reported.
					if isHotPaused(id) {
						return
					}
					// Liveness via ping (universal across agent versions); disk via
					// disk_stats (best-effort — older baked agents lack the op).
					alive, d, runtimeReady, runtimeReason := guestProbe(id)
					// What a stop of this box reads to tell a hung guest (guest_liveness.go).
					noteGuestProbe(id, alive)
					if alive {
						markBootReady(id) // a live box is permanently watchdog-exempt
					}
					pr := sbxProbe{agent: sbxAgentEntry{SandboxID: id, Ready: alive, RuntimeReady: runtimeReady, RuntimeReason: runtimeReason}}
					if d != nil {
						pr.disk = &sbxDiskEntry{SandboxID: id, TotalBytes: d.TotalBytes, AvailBytes: d.AvailBytes, UsedPct: d.UsedPct}
					}
					results <- pr
				}(sid)
			}
			wg.Wait()
			close(results)
			out := make([]sbxDiskEntry, 0, len(owned))
			agents := make([]sbxAgentEntry, 0, len(owned))
			for r := range results {
				if r.disk != nil {
					out = append(out, *r.disk)
				}
				agents = append(agents, r.agent)
			}
			body["sandboxDiskStats"] = out
			body["sandboxAgentReady"] = agents

			// Per-sandbox host-side resource usage, read straight from the
			// VM's cgroup v2 scope (cpu.stat usage_usec = cumulative CPU-µs
			// the VM burned on the host; memory.current = bytes resident).
			// Pure local file reads — no guest RPC — so we do it inline on
			// the same 30s cadence. The CP turns cumulative usage_usec into a
			// live cpu% by delta vs the previous heartbeat's stored value.
			type sbxResEntry struct {
				SandboxID       string `json:"sandboxId"`
				CPUUsageUsec    int64  `json:"cpuUsageUsec"`
				MemCurrentBytes int64  `json:"memCurrentBytes"`
				// omitempty: an older CP ignores it, and a newer CP treats
				// its absence as "unknown limit" — so host and CP can roll
				// in either order.
				MemLimitBytes int64 `json:"memLimitBytes,omitempty"`
				// What this VM can be resized to live (live_resize.go).
				// omitempty for the same reason: either side may be older.
				LiveResize *liveResizeRange `json:"liveResize,omitempty"`
			}
			res := make([]sbxResEntry, 0, len(owned))
			for _, sid := range owned {
				cpu, mem, memMax, ok := cgroupResStatsFor(sid)
				if !ok {
					continue
				}
				res = append(res, sbxResEntry{SandboxID: sid, CPUUsageUsec: cpu, MemCurrentBytes: mem, MemLimitBytes: memMax, LiveResize: liveRangeFor(sid)})
			}
			if len(res) > 0 {
				body["sandboxResStats"] = res
			}
		}
		// Chunk-warmer: tell CP which templates we've pre-cached chunks
		// for. CP responds with the list of templates we should still
		// be warming. Both sides idempotent — if the warmer hasn't
		// initialized yet (S3 disabled), this is just an empty array.
		if casWarm != nil {
			body["warmedTemplates"] = casWarm.Warmed()
		}
		// Installed source version, written by install.sh into
		// /etc/platinum/install-version. Lets the topology view show
		// drift between hosts (e.g. "h1 git:abc123, h2 git:def456").
		// Cached after first successful read to avoid the file-stat
		// every 5 s — the file's content is immutable per install.
		if v := readInstalledVersion(); v != "" {
			body["installedVersion"] = v
		}
		var resp struct {
			Stale                     []string `json:"stale"`
			ReapDisk                  []string `json:"reapDisk"`
			ReapTemplates             []string `json:"reapTemplates"`
			SerializeTemplateEviction bool     `json:"serializeTemplateEviction"`
			ChExitEvidence            bool     `json:"chExitEvidence"`
			// flags.root_disk_direct (root_disk_direct.go). Absent from a CP
			// that predates it: root disks keep the mode they have.
			RootDiskDirect *bool `json:"rootDiskDirect"`
			// flags.net_locks_create_first (netlocks_create_first.go). Absent
			// from a CP that predates it: the order stays as it was.
			NetLocksCreateFirst *bool `json:"netLocksCreateFirst"`
			// flags.restore_attach_fast (restore_attach_fast.go). Absent from a
			// CP that predates it: attaches run as they did.
			RestoreAttachFast *bool `json:"restoreAttachFast"`
			// flags.l2_bind_group_commit (l2_bind_group.go). Absent from a CP
			// that predates it: each start commits its own bindings.
			L2BindGroupCommit *bool `json:"l2BindGroupCommit"`
			// flags.meter_bind_group_commit (netmeter_group.go). Absent from a
			// CP that predates it: each start creates its own meter binding.
			MeterBindGroupCommit *bool `json:"meterBindGroupCommit"`
			// flags.guest_tmp_no_flush (guest_tmp_flush.go). Absent from a CP
			// that predates it: guests' /tmp stays as it is.
			GuestTmpNoFlush *bool `json:"guestTmpNoFlush"`
			// flags.restore_net_fast_verify (restore_net_fast.go). Absent from a
			// CP that predates it: restores verify and settle as before.
			RestoreNetFastVerify *bool `json:"restoreNetFastVerify"`
			// flags.guest_kvm (guest_kvm.go). Absent from a CP that predates
			// it: guests' kvm module stays as it is.
			GuestKVM *bool `json:"guestKvm"`
			// flags.snapshot_warm_capture (snapshot_warm.go). Absent from a CP
			// that predates it: user snapshots stay disk-only, creates from
			// them cold-boot.
			SnapshotWarmCapture *bool `json:"snapshotWarmCapture"`
			// The flag or any org's snapshotWarmCapture override
			// (snapshot_warm.go warmCaptureOn). Absent from a CP that predates
			// it: only the flag counts.
			SnapshotWarmCaptureAny *bool `json:"snapshotWarmCaptureAny"`
			// Scratch files this host should delete (scratch_disk.go); absent
			// from a control plane that predates them, or when it had no opinion.
			ScratchDrop []string `json:"scratchDrop"`
			Warm        []struct {
				TemplateID    string `json:"templateId"`
				ManifestS3Key string `json:"manifestS3Key"`
				TotalSize     int64  `json:"totalSizeBytes"`
			} `json:"warm"`
			// Authoritative keep-set for snapshot-template eviction + manifest
			// keys for sidecar-less rootfs eviction (see setEvictState). Absent
			// on older CPs → nil → the sweeps fail-closed (evict nothing new).
			KeepSnapshots     []string `json:"keepSnapshots"`
			TemplateManifests []struct {
				Name          string `json:"name"`
				ManifestS3Key string `json:"manifestS3Key"`
			} `json:"templateManifests"`
			// Org-secrets epoch per sandbox. The heartbeat runs every 5 s
			// against the lease loop's 15 s, so this is the FASTER
			// revocation signal: an epoch here that disagrees with the one
			// a lease was armed under fails condition 4 of the health gate
			// and the credential is zeroized on the next sweep. Absent on a
			// CP that predates the feature → nil → the gate falls back to
			// the epoch the lease itself carried.
			SecretsEpochs map[string]int64 `json:"secretsEpochs"`
			// Set when the CP had to cut the feed short. A partial map must not
			// be read as "these are the only sandboxes with secrets" — past the
			// cap the same ids fall off every time, so the ones that dropped
			// would never be leased again.
			SecretsEpochsTruncated bool                          `json:"secretsEpochsTruncated"`
			RegionalCacheConfig    *regionalCacheHeartbeatConfig `json:"regionalCacheConfig"`
			// One L2 node's object sample to check against the local
			// chunk cache (l2probe.go). Absent on most beats.
			L2Probe *l2ProbeWire `json:"l2Probe"`
			// Public keys the volume gateway verifies X-Pt-Vol-Grant with.
			VolGrantKeys *volGrantKeyring `json:"volGrantKeys"`
			// Sandbox groups the CP authorises to talk to each other on the
			// guest bridge (infra/celld/PEERING.md). ABSENT MEANS NONE here,
			// unlike SecretsEpochs two fields up where absent means "no
			// opinion": this drives an ALLOWLIST, so the only safe reading of
			// silence is "authorise nothing", and an old CP that never sends
			// the field therefore keeps guest-to-guest traffic dropped —
			// which is exactly today's behaviour.
			PeerGroups []peerGroupWire `json:"peerGroups"`
		}
		// Capture the owned set at send time. The control plane judges it
		// against the moment the beat arrives: a running sandbox older than
		// 60 s that is missing from the list is marked failed-start and its
		// VM reaped as stale on the next beat (prod 2026-09-16 and
		// 2026-09-23: healthy VMs created while a beat was still building).
		var l2ProbeSent *l2ProbeAnswer
		if a := pendingL2ProbeAnswer(); a != nil {
			body["l2Probe"] = a
			l2ProbeSent = a
		}
		sendOwned, sendInMap := ownedSandboxSnapshot()
		ownedAt := time.Now()
		body["ownedSandboxes"] = sendOwned
		if tick%6 == 0 {
			if dirs := jailDirsNotInVMs(sendInMap); len(dirs) > 0 {
				body["diskJailDirs"] = dirs
			}
			// Every scratch disk here, running or not (scratch_disk.go). Not
			// sent when the directory is unreadable: [] means "none here".
			if files, ok := scratchReport(); ok {
				body["scratchDisks"] = files
			}
		}
		buildMs := time.Since(buildStart).Milliseconds()
		body["heartbeatBuildMs"] = buildMs
		body["ownedSandboxesAgeMs"] = time.Since(ownedAt).Milliseconds()
		if buildMs > 10_000 {
			log.Printf("[host-agent] WARN heartbeat took %dms to build (tick %d): a probe is stalling the beat", buildMs, tick)
		}
		if err := postHeartbeat(fmt.Sprintf("/internal/hosts/%s/heartbeat", hostID), body, &resp); err != nil {
			// A silently dropped heartbeat is indistinguishable from a
			// healthy agent: the loop keeps ticking, the process keeps
			// logging everything else, and the only symptom is the host
			// ageing out to `lost` on the control plane while every other
			// route from the same process still works. Say it out loud,
			// rate-limited so a CP outage cannot flood the journal.
			noteHeartbeatPostFailure(err)
			requeueL2ProbeAnswer(l2ProbeSent)
			continue
		}
		heartbeatFailureState.Lock()
		heartbeatFailureState.reason = ""
		heartbeatFailureState.Unlock()
		noteAcceptedSecretsCapability(advertisedSecretsV)
		if regionalCacheClient != nil && resp.RegionalCacheConfig != nil {
			if err := applyRegionalCacheHeartbeat(regionalCacheClient, regionalCacheHTTPConfig, hostID, region, *resp.RegionalCacheConfig); err != nil {
				// Retain the last valid client until its signed grant expires. A
				// malformed/transient CP response must never replace a working
				// topology, and expiry naturally returns this path to static/S3.
				log.Printf("[host-agent] regional cache: rejected heartbeat topology: %v", err)
			} else {
				volNoteL2Topology(*resp.RegionalCacheConfig)
			}
		}
		volNoteGrantKeys(resp.VolGrantKeys)
		noteRootDiskDirect(resp.RootDiskDirect)
		noteNetLocksCreateFirst(resp.NetLocksCreateFirst)
		noteRestoreAttachFast(resp.RestoreAttachFast)
		noteL2BindGroupCommit(resp.L2BindGroupCommit)
		noteMeterBindGroupCommit(resp.MeterBindGroupCommit)
		noteGuestTmpNoFlush(resp.GuestTmpNoFlush)
		noteRestoreNetFastVerify(resp.RestoreNetFastVerify)
		noteGuestKVM(resp.GuestKVM)
		noteSnapshotWarmCapture(resp.SnapshotWarmCapture, resp.SnapshotWarmCaptureAny)
		chExitEvidence.Store(resp.ChExitEvidence)
		takeL2Probe(resp.L2Probe)
		noteSecretsEpochFeed(resp.SecretsEpochs, resp.SecretsEpochsTruncated)
		// Only a CHANGED answer costs a reconcile. A cell ensemble that has
		// to re-form is the expensive failure mode here (PEERING.md), so the
		// steady state must be zero nft transactions, not "cheap" ones —
		// this runs every 5 s forever, on every host.
		if setPeerGroups(resp.PeerGroups) {
			reconcilePeerSets()
		}
		// Refresh the evictor's keep-list + manifest map. Only overwrite when
		// the CP actually sent the field (nil = old CP / transient omission),
		// so a single fieldless response can't blank a good keep-set.
		if resp.KeepSnapshots != nil || resp.TemplateManifests != nil {
			var manifests map[string]string
			if resp.TemplateManifests != nil {
				manifests = make(map[string]string, len(resp.TemplateManifests))
				for _, m := range resp.TemplateManifests {
					if m.Name != "" && m.ManifestS3Key != "" {
						manifests[m.Name] = m.ManifestS3Key
					}
				}
			}
			setEvictState(resp.KeepSnapshots, manifests)
		}
		if casWarm != nil && len(resp.Warm) > 0 {
			targets := make([]cas.WarmTarget, 0, len(resp.Warm))
			for _, w := range resp.Warm {
				targets = append(targets, cas.WarmTarget{
					TemplateID: w.TemplateID, ManifestS3Key: w.ManifestS3Key, TotalSize: w.TotalSize,
				})
			}
			casWarm.Enqueue(targets)
		}
		applyStaleList(resp.Stale, sendInMap)
		reaped := 0
		for _, sid := range resp.ReapDisk {
			// NEVER delete a jail dir we are actively working in.
			//
			// The CP decides what is orphaned from ITS view, and a
			// restore_clone in flight looks exactly like an orphan to it:
			// the jail dir exists, config.json is written, but no VM is
			// live yet. Deleting it mid-restore produced
			//
			//   sandbox.restore_clone failed: open …/snap/config.json:
			//   no such file or directory
			//
			// on prod 2026-08-10. The host is the only party that knows
			// what it is doing right now, so the check belongs here. Skipped
			// dirs are not lost — the CP re-sends ReapDisk on the next
			// heartbeat, by which time the command has finished.
			if sandboxBusy(sid) {
				log.Printf("[host-agent] heartbeat: NOT reaping %s — a command is in flight on it", sid)
				continue
			}
			moved, err := trashJailDir(sid)
			if err != nil {
				log.Printf("[host-agent] heartbeat: reap-disk %s failed: %v", sid, err)
				continue
			}
			releaseStoppedIPHold(sid) // the jaildir has left vms/ (or was already gone): no resume, no claim on the address
			if moved {
				reaped++
			}
		}
		if reaped > 0 {
			log.Printf("[host-agent] heartbeat: reaped %d orphan jaildirs (moved to vms-trash, deleting in background)", reaped)
		}
		// Off the beat: freeing a large file is not free (scratch_disk.go).
		if len(resp.ScratchDrop) > 0 {
			drops := append([]string(nil), resp.ScratchDrop...)
			go scratchApplyDrops(drops)
		}
		reapedTemplates := 0
		for _, name := range resp.ReapTemplates {
			if name == "" || name == "_kernel" || name == "." || name == ".." || strings.ContainsAny(name, "/") || strings.Contains(name, "..") {
				continue
			}
			if removed, err := evictTemplateDir(filepath.Join(dataRoot, "templates", name), resp.SerializeTemplateEviction); err != nil {
				log.Printf("[host-agent] heartbeat: reap-template %s failed: %v", name, err)
			} else if !removed {
				log.Printf("[host-agent] heartbeat: reap-template %s deferred: materialize in flight", name)
			} else {
				reapedTemplates++
			}
		}
		if n := reapedTemplates; n > 0 {
			log.Printf("[host-agent] heartbeat: reaped %d orphaned template dir(s)", n)
		}
	}
}

// ownedSandboxSnapshot is the set of sandboxes this host owns right now: every
// VM in the vms map plus every VM held for re-adoption, sorted. inMap holds the
// same ids, each with the VM it stands for.
//
// Held VMs are alive and this host owns them, so they must be advertised too.
// Without them the control plane flips them to failed-start, releases their
// capacity, and then hands them back as stale, which reaps the very VMs
// recovery just spared. Deletion authority is unaffected: a genuinely deleted
// sandbox is still returned as stale and still reaped.
func ownedSandboxSnapshot() (owned []string, inMap map[string]reportedVM) {
	vmsMu.Lock()
	owned = make([]string, 0, len(vms))
	inMap = make(map[string]reportedVM, len(vms))
	for id := range vms {
		// A warm-capture builder is no sandbox of the control plane's, and the
		// beat's per-sandbox guest probes must not reach it while it is frozen
		// and paused for its capture (snapshot_warm.go).
		// Nor is a build VM (build_vm.go).
		if isWarmBuilder(id) || isBuildVM(id) {
			continue
		}
		owned = append(owned, id)
		inMap[id] = reportedVMLocked(id)
	}
	vmsMu.Unlock()
	for id, p := range pendingSnapshot() {
		if _, dup := inMap[id]; dup {
			continue
		}
		owned = append(owned, id)
		inMap[id] = reportedVM{pending: p}
	}
	sort.Strings(owned)
	return owned, inMap
}

// jailDirsNotInVMs lists sbx_* subdirs of dataRoot/vms that aren't in the
// in-memory vms map. The CP decides which of these are truly safe to delete
// (vs e.g. stopped sandboxes that need their disk kept around for resume).
func jailDirsNotInVMs(inMap map[string]reportedVM) []string {
	entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err != nil {
		return nil
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if !strings.HasPrefix(name, "sbx_") {
			continue
		}
		if _, tracked := inMap[name]; tracked {
			continue
		}
		out = append(out, name)
		if len(out) >= 5000 {
			break
		} // CP-side hard cap; don't blow the request body
	}
	return out
}

// reapStaleVM kills the CH for a sandbox the control plane no longer claims,
// removes the vmEntry, and best-effort-cleans the on-disk vmdir. Used by the
// heartbeat reconciliation path to drain orphans left over from races between
// host-agent restarts and sandbox deletes. Only the VM the verdict was about
// goes (reportedVM), and not under a boot or teardown; false means the sandbox
// has moved on from it. The caller holds the sandbox's staleReapFence.
func reapStaleVM(sandboxID string, reported reportedVM) bool {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	if !stillStaleLocked(sandboxID, reported) {
		vmsMu.Unlock()
		return false
	}
	defer forgetSandboxDiskLimits(sandboxID) // vm_disklimits.go
	defer forgetSandboxGuestSRSO(sandboxID)  // guest_srso.go
	if ok {
		untrackVM(sandboxID)
	}
	vmsMu.Unlock()
	if !ok {
		// Held for re-adoption and the control plane says it is gone (the row
		// was deleted while this agent was down). The CP is the authority on
		// deletion, so take it down now instead of waiting out the retry
		// budget. forceKillWedgedCHFromDisk kills every CH on the jail, tears
		// down the TAP and releases the IP.
		if p := dropPending(sandboxID); p != nil {
			log.Printf("[host-agent] reapStaleVM: %s was held for recovery retry; force-killing", sandboxID)
			// forceKillWedgedCHFromDisk owns the address: it releases it when the
			// VM is confirmed dead and HOLDS it when the VM outlived SIGKILL.
			// The unconditional releaseIP that used to follow undid the hold and
			// double-released the ordinary case.
			if err := forceKillWedgedCHFromDisk(sandboxID); err != nil {
				log.Printf("[host-agent] reapStaleVM: %s NOT reclaimed: %v", sandboxID, err)
			}
			return true
		}
		// A stopped/deleted sandbox has no vmEntry.  Do not infer that from a
		// missing map entry alone: if a CH still owns its api socket, make the
		// verified wedge killer prove death first.
		jailDir := filepath.Join(dataRoot, "vms", sandboxID)
		if findCHPidForSock(filepath.Join(jailDir, "api.sock")) > 0 {
			if err := forceKillWedgedCHFromDisk(sandboxID); err != nil {
				log.Printf("[host-agent] reapStaleVM: %s live untracked CH not reclaimed: %v", sandboxID, err)
			}
			return true
		}
		return true
	}
	// Use the verified jail-scoped killer rather than an unbounded pgrep loop.
	if survivors := killCHAndWait(v.cmd, v.jailDir); len(survivors) > 0 {
		holdGuestIPForSurvivingCH(sandboxID, v.ip, survivors, "stale reap")
		log.Printf("[host-agent] reapStaleVM: %s CH pid(s) %v survived; retained for retry", sandboxID, survivors)
		return true
	}
	// Full TAP teardown, not a bare `ip link del`: teardownTAP also drops the
	// per-TAP egress jump+chain (in the right order — nft won't delete a
	// referenced chain). A bare link-del leaked the chain, so a recycled IP
	// inherited the dead sandbox's egress policy (connectivity loss / security).
	if v.tapName != "" {
		teardownTAPBehindStarts(v.tapName)
	}
	// Release the IP slot back to the pool. Without this the reaped VM's IP
	// leaked in usedIPs until a host-agent restart (no periodic pool rebuild),
	// slowly draining the /16 — and this is the routine heartbeat-driven stale
	// reap path, so it leaked on every reap. Mirror teardownVM.
	if v.ip != "" {
		var hi, lo int
		if n, _ := fmt.Sscanf(v.ip, "10.42.%d.%d", &hi, &lo); n == 2 {
			releaseIP((hi << 8) | lo)
		}
	}
	// A cell's storage identity is bound to that address: it dies with it, as in
	// teardownVM (2026-11-18 review).
	releaseCellS3Identity(sandboxID)
	// THE JAIL DIR IS NOT OURS TO DELETE. `stale` is owned − live, and the CP
	// computes `live` as state NOT IN ('deleted','failed-start') — so every row
	// the control plane MARKS failed-start without deleting arrives here, and
	// this line then removed the customer's rootfs, snapshots and local backup.
	// That is what silently undid #606: the host-loss path deliberately stopped
	// tombstoning so the disk would survive an unreachable host, and the moment
	// that host came back and heartbeated, this reap destroyed exactly the data
	// the fix existed to keep. The comment on the CP side ("only the VM gets
	// reaped") was wrong about its own blast radius.
	//
	// Killing the process is the resource half and stays. Deleting the disk is
	// the data half and belongs to reapDisk, which is the only path carrying the
	// CP's proof: its keep-set (hosts.ts) holds every row whose deleted_at is
	// NULL, plus in-flight migrations, replicas and unarchives. A genuinely
	// deleted sandbox is handed to reapDisk within 30 minutes of its tombstone,
	// so this leaks a jail dir for at most that long — bounded, and paid in disk
	// rather than in someone's work.
	return true
}

// Long-poll tuning for command pickup.
//
// pollWaitMs is how long we ask the CP to hold an idle poll open, and it must
// MATCH the CP's cap. The CP honours a wait only up to MAX_POLL_WAIT_MS
// (apps/api/src/api/hosts.ts = 8000), so 8s both removes ~99% of polls
// (25/s/host -> ~0.12/s/host) and keeps a wedged-connection freeze near the 3s
// the header-timeout fix established. Asking for MORE than the cap is actively
// harmful: the CP returns at ~8s but idleBackoff below expected ~pollWaitMs, so
// an honored wait gets misread as an old CP (see its comment).
//
// pollTimeout must exceed pollWaitMs or every long-poll reads as a failure. The
// margin covers CP scheduling plus the round trip.
const (
	// How long the CP holds an idle poll open. Match the CP cap (MAX_POLL_WAIT_MS
	// in apps/api/src/api/hosts.ts = 8000). Asking for more makes idleBackoff
	// below misread an honored ~8s wait as an old CP and reopen a 25ms per-cycle
	// lost-wake gap.
	pollWaitMs = 8000
	// Whole-request ceiling: must exceed pollWaitMs or every long-poll reads as a
	// failure. This is NOT the wedge detector — see pollHeaderTimeout.
	pollTimeout = 25 * time.Second
	// THE WEDGE DETECTOR. The CP flushes response HEADERS immediately and streams the
	// body once work arrives, so a healthy long-poll produces headers in milliseconds
	// however long the body takes. A wedged keep-alive connection (edge half-closed it,
	// request sits "awaiting headers") produces nothing — and is caught here, in 3s,
	// exactly as before long-polling existed.
	//
	// This is what lets pollWaitMs be long without giving back the 3s bound that fixed
	// the original 27.7s command-pickup freeze.
	pollHeaderTimeout = 3 * time.Second
)

// Dedicated transport for the command poll. Cloned from the default so TLS, proxy and
// dial settings are unchanged; only ResponseHeaderTimeout is added, and only here —
// every other call keeps DefaultTransport, where a short header timeout would be wrong.
// The header timeout fails one request; withHTTP2Health is what retires the dead
// connection under it (cp_http2.go).
var pollTransport = func() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.ResponseHeaderTimeout = pollHeaderTimeout
	return withHTTP2Health(t)
}()

var pollClient = &http.Client{Transport: pollTransport, Timeout: pollTimeout}

// idleBackoff decides how long to sleep after an EMPTY command poll.
//
// It infers whether the control plane honoured our wait_ms from how long the
// request actually took, rather than from a version handshake — so CP and agent
// can be rolled out in either order:
//
//   - The CP waited (elapsed near pollWaitMs) -> 0. Sleeping again would just add
//     latency on top of a wait the server already performed.
//   - The CP answered instantly (an older build that ignores wait_ms) -> the old
//     25ms cadence. Without this the loop would hot-spin with no sleep at all,
//     which is far worse than the busy-poll being replaced.
//
// Half of pollWaitMs is the threshold: comfortably above any real round trip,
// comfortably below a genuine wait, and it still classifies correctly if the CP
// returns early because work arrived.
func idleBackoff(elapsed time.Duration) time.Duration {
	if elapsed < pollWaitMs*time.Millisecond/2 {
		return 25 * time.Millisecond
	}
	return 0
}

func pollLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}
		var cmds []hostCommand
		// LONG-POLL. We ask the CP to hold the request open until work exists
		// (pollWaitMs) instead of asking again every 25ms. Each ask is a WRITE
		// transaction on the CP's database, and measured on prod 2026-08-02 this
		// endpoint alone was 55.6% of all table-scan load and ~50 of 57 tx/s.
		// Holding the request costs the CP a socket, not a database connection.
		//
		// Delivery gets FASTER, not slower: an enqueue wakes the waiter
		// immediately, where before it waited out the rest of a 25ms sleep.
		//
		// TIMEOUT. This must exceed pollWaitMs or every poll "fails". That
		// partially relaxes a deliberate earlier fix: the timeout was cut from
		// 30s to 3s because this loop is SEQUENTIAL, so one wedged keep-alive
		// connection froze ALL command pickup for the full timeout — measured
		// live as a 27.7s queue delay ("the random 30s create" tail). We keep
		// that risk small by choosing a SHORT wait: 5s still removes ~99% of
		// polls, and bounds a wedge at pollTimeout rather than 30s. The
		// wedge is still self-healing — the failed request evicts the dead
		// connection and the retry opens a fresh one.
		start := time.Now()
		url := fmt.Sprintf("/internal/hosts/%s/commands/poll?max=4&wait_ms=%d", hostID, pollWaitMs)
		// ON the shutdown context. SIGTERM aborts a long poll the CP is still holding, and
		// the CP claims nothing for a client that has gone (hosts.ts /commands/poll), so
		// the command stays pending for the next agent instead of being handed to one that
		// is exiting. A batch the CP already wrote but we never decoded is unacked, and the
		// poll's redelivery hands it to the next agent.
		if err := postJSONClientCtx(ctx, pollClient, url, nil, &cmds); err != nil {
			if ctx.Err() != nil {
				return
			}
			log.Printf("[host-agent] poll error: %v", err)
			// A 403 on our OWN command queue is not a transport problem and is
			// never going to clear on its own: this control plane does not
			// accept this host's credential. Left as a bare `status=403` it is
			// indistinguishable from a blip, repeated twice a second for ever,
			// while every create anywhere answers "no capacity".
			noteHostCredentialRefused(err)
			noteCPUnreachable(err)
			time.Sleep(500 * time.Millisecond)
			continue
		}
		noteCPReachable()
		elapsed := time.Since(start)
		// Healthy poll cycle (agent alive + CP reachable) → ping the uptime
		// heartbeat, throttled. Absence of this is the "host went quiet" alarm.
		maybeHeartbeat(ctx)
		if len(cmds) == 0 {
			// SELF-TUNING FALLBACK. An older CP ignores wait_ms and answers
			// instantly; without this guard we would hot-spin with no sleep at
			// all — far worse than the 25ms loop we are replacing. So infer
			// support from behaviour rather than from a version handshake: a
			// server that actually waited took roughly pollWaitMs, and needs no
			// client-side sleep. One that returned at once did not, so fall back
			// to exactly the old cadence. This makes CP and agent rollouts order-
			// independent in both directions.
			if d := idleBackoff(elapsed); d > 0 {
				time.Sleep(d)
			}
			continue
		}
		// At-least-once hardening (pairs with the CP's unacked-redelivery):
		//  1. ACK receipt so the CP stops redelivering this batch.
		//  2. Dedupe by command id — a redelivery whose original DID arrive
		//     (our ack got lost instead) must not execute twice.
		ids := make([]string, 0, len(cmds))
		fresh := cmds[:0]
		receivedAt := time.Now()
		for _, c := range cmds {
			c.receivedAt = receivedAt
			ids = append(ids, c.ID)
			if _, dup := inflightCmds.LoadOrStore(c.ID, struct{}{}); dup {
				continue
			}
			fresh = append(fresh, c)
		}
		go func(ids []string) {
			body := map[string]any{"ids": ids}
			for attempt := 0; attempt < 3; attempt++ {
				if postJSONTimeout(fmt.Sprintf("/internal/hosts/%s/commands/ack", hostID), body, nil, 3*time.Second) == nil {
					return
				}
				time.Sleep(300 * time.Millisecond)
			}
		}(ids)
		for _, c := range fresh {
			if c.Op == "sandbox.egress_policy" {
				// Policy pushes and their timeout compensations are ordered by
				// the CP while it holds the sandbox policy lock. Executing every
				// command in an independent goroutine destroyed that order: a
				// slow earlier apply could finish after its rollback and leave
				// the stale policy installed. Serialize this rare operation;
				// lifecycle/spawn commands keep their existing parallelism.
				select {
				case egressPolicyCommandQueue <- c:
				case <-ctx.Done():
					return
				}
				continue
			}
			dispatchHostCommand(ctx, c, hostCommandRunner)
		}
	}
}

// dispatchHostCommand starts c's handler.
//
// The count goes up HERE, before the goroutine exists. pollLoop returns on SIGTERM and
// main calls drainInFlightCommands right after; a goroutine spawned a moment earlier
// may not have been scheduled yet, so a count taken inside it can still be 0 and the
// drain lets the process exit with the command claimed, acked and never run. Prod,
// 2026-10-17 00:17:24, the deploy-hosts canary roll of 51.158.248.122: "shutdown: no
// command in flight" at .011205, the create it had just claimed logged at .011973, the
// process exited at .278 and the create stayed in_progress with the client's wait
// running out on a box that never booted (sbx_01M53KGWEXY0ZAA81MH991H1SE).
//
// NOT the shutdown context. SIGTERM cancels `ctx`, and a handler that was
// mid-materialize on the old agent died with "context canceled" (node-1, 2026-09-15
// 19:17:56) - the create failed for the tenant so that the roll could proceed a second
// sooner. Commands run to completion; drainInFlightCommands bounds how long main waits
// for them after the poll loop ends.
func dispatchHostCommand(ctx context.Context, c hostCommand, run func(context.Context, hostCommand)) {
	trackCommandStart(c)
	go func() {
		defer trackCommandDone(c)
		run(context.WithoutCancel(ctx), c)
	}()
}

var egressPolicyCommandQueue = make(chan hostCommand, 128)

// hostCommandRunner runs one command; a seam for the poll-loop tests.
var hostCommandRunner = executeHostCommand

func executeHostCommand(ctx context.Context, c hostCommand) {
	// Keep the id in the dedupe map for a grace period after the completion
	// lands — a redelivery already in flight when we completed must still be
	// recognized as a duplicate.
	defer time.AfterFunc(30*time.Second, func() { inflightCmds.Delete(c.ID) })
	handle(ctx, c)
}

// serialHostCommandLoop is split from the production handler so ordering is a
// directly testable invariant rather than a comment beside a goroutine.
func serialHostCommandLoop(ctx context.Context, commands <-chan hostCommand, run func(hostCommand)) {
	for {
		select {
		case <-ctx.Done():
			return
		case c := <-commands:
			run(c)
		}
	}
}

// inflightCmds: command ids this agent has accepted (executing or recently
// completed). Guards against double-execution under the CP's at-least-once
// redelivery. Entries are dropped 30s after completion.
var inflightCmds sync.Map

type hostCommand struct {
	ID        string          `json:"id"`
	HostID    string          `json:"host_id"`
	SandboxID *string         `json:"sandbox_id"`
	Op        string          `json:"op"`
	Payload   json.RawMessage `json:"payload"`
	// The control plane's reaper deadline for this command, counted from when
	// it was picked. Absent from an older control plane; see offload_deadline.go.
	VisibilityTimeoutS *int64 `json:"visibility_timeout_s,omitempty"`
	// When this agent first received the command (monotonic). Set by the poll
	// loop; zero for a command that did not arrive through it.
	receivedAt time.Time
}

type templateMaterializeFn func(
	context.Context,
	string,
	string,
	string,
	string,
	int64,
) error

func runTemplateMaterializeCommand(
	ctx context.Context,
	payload json.RawMessage,
	materialize templateMaterializeFn,
) (map[string]any, error) {
	var p struct {
		TemplateID       string `json:"templateId"`
		ManifestS3Key    string `json:"manifestS3Key"`
		ManifestS3Bucket string `json:"manifestS3Bucket"`
		RootfsPath       string `json:"rootfsPath"`
		TotalSizeBytes   int64  `json:"totalSizeBytes"`
	}
	if err := json.Unmarshal(payload, &p); err != nil {
		return nil, fmt.Errorf("template.materialize: invalid payload: %w", err)
	}
	if p.ManifestS3Key == "" || p.RootfsPath == "" {
		return nil, fmt.Errorf("template.materialize: manifestS3Key and rootfsPath are required")
	}
	if materialize == nil {
		return nil, fmt.Errorf("template.materialize: CAS materializer not configured (PT_S3_* unset)")
	}

	tMat := time.Now()
	// MaterializeFrom owns freshness. It checks the manifest ETag sidecar before
	// accepting an existing file, and reassembles stale bytes. A bare os.Stat
	// here would falsely report success for a reused path from an older build.
	if err := heavyOpBackground(func() error {
		return materialize(
			ctx,
			p.ManifestS3Bucket,
			p.TemplateID,
			p.ManifestS3Key,
			p.RootfsPath,
			p.TotalSizeBytes,
		)
	}); err != nil {
		return nil, fmt.Errorf("template.materialize: %w", err)
	}
	ms := time.Since(tMat).Milliseconds()
	log.Printf("[perf] prewarm materialize=%dms (template=%s) — first create here no longer pays it", ms, p.TemplateID)
	return map[string]any{"templateId": p.TemplateID, "ms": ms}, nil
}

// reportedError is a failed command's error as the journal and the alert get it.
// A build's can end in a line of its output (build_failure_detail.go); of a build
// that was given variables that is only for the control plane, which has the whole
// error under the same command id. A full disk is this host's, so it is still named.
func reportedError(c hostCommand, errMsg string) string {
	var p struct {
		BuildEnv map[string]string `json:"buildEnv"`
	}
	if _ = json.Unmarshal(c.Payload, &p); len(p.BuildEnv) == 0 {
		return errMsg
	}
	step, line, _ := strings.Cut(errMsg, " — ")
	if strings.Contains(strings.ToLower(line), "no space left on device") {
		step += " (disk full)"
	}
	return step
}

func handle(ctx context.Context, c hostCommand) {
	t0 := time.Now()
	ctx = withVolCmdDeadline(ctx, c)
	sbxLabel := ""
	if c.SandboxID != nil {
		sbxLabel = *c.SandboxID
	}
	var hotSettleErr error
	if !quietCmdReceipt[c.Op] { // quietCmdReceipt says why
		log.Printf("[host-agent] cmd %s op=%s sbx=%s", c.ID, c.Op, sbxLabel)
	}
	// A row the control plane addressed to ANOTHER host never runs here, and
	// is not completed from here either (its completion is that host's to
	// post). The claim only ever returns this host's rows (hostCommandClaim.ts:
	// WHERE host_id = :id ... RETURNING *, host_id NOT NULL), so this refuses
	// nothing legitimate; it bounds what a claim bug could do. A row with no
	// host_id at all is not refused: no control plane sends one, and treating
	// absence as a mismatch could only ever turn real work away.
	if c.HostID != "" && hostID != "" && c.HostID != hostID {
		captureErr(fmt.Errorf("refusing command %s (%s): addressed to host %s, this is %s", c.ID, c.Op, c.HostID, hostID),
			"host-command-misaddressed", map[string]string{"op": c.Op, "cmd": c.ID})
		return
	}
	// Hold this sandbox against the disk reaper for as long as we are acting on
	// it. Marked HERE, at the single dispatch choke point, rather than inside
	// each spawn path: a registry that guards some entry points and not others
	// looks correct and silently fails on the one that was missed.
	if sbxLabel != "" {
		markSandboxBusy(sbxLabel)
		defer clearSandboxBusy(sbxLabel)
		// And against the heartbeat's stale reap while this command builds
		// the VM or tears it down (applyStaleList), up to the control plane's
		// deadline for it.
		if vmLifecycleOps[c.Op] || vmTeardownOps[c.Op] {
			defer holdBootAgainstStaleReap(sbxLabel, bootHoldUntil(c))()
		}
		// A hot-paused VM (hot_pause.go) is settled before any command for it
		// runs: a start resumes it in place, a delete ends the pause with the
		// guest still paused, every other command finds the stopped sandbox
		// today's stop would have left, or fails when that stop rolled back
		// (the VM is paused in place again, its memory whole).
		hotSettleErr = hotBeforeCommand(c.Op, sbxLabel, c.ID)
	}
	// The org's own disk limits for the VM this command brings up, or none:
	// recorded before the command runs, so every disk the boot or restore
	// builds gets them (vm_disklimits.go). A command without them forgets any.
	if vmLifecycleOps[c.Op] {
		noteSandboxDiskLimits(c.Op, sbxLabel, c.Payload)
		// And the guest SRSO mode the control plane chose for its cold boot
		// (guest_srso.go), or none.
		noteSandboxGuestSRSO(c.Op, sbxLabel, c.Payload)
	}
	if c.Op == "sandbox.delete" || c.Op == "sandbox.archive" || c.Op == "sandbox.delete_dir" {
		defer forgetSandboxDiskLimits(sbxLabel)
		defer forgetSandboxGuestSRSO(sbxLabel)
	}
	// Record a disk marker for long-running reconcilable ops (template.build*,
	// sandbox.archive/backup) so that if THIS agent is killed mid-op by a restart,
	// startup recovery finds the marker and terminalizes the command 'failed' at once
	// — instead of the template/sandbox zombying until the CP visibility-timeout
	// (~100 min for builds). No-op for other ops. Removed on completion below.
	// templateId is pulled generically from the payload (build ops carry it) so the
	// completion posted at recovery can cascade the template→failed transition.
	if reconcilableOps[c.Op] {
		var idp struct {
			TemplateID string `json:"templateId"`
		}
		_ = json.Unmarshal(c.Payload, &idp)
		writeInflightMarker(c, idp.TemplateID)
		defer removeInflightMarker(c)
	}
	var (
		result      any
		errMsg      string
		stateUpdate map[string]any
		// Set by a boot that carries its mounted volume reports in this
		// completion (vol_carry.go); taken after the switch.
		volCarryTake func() volCarriedSet
	)
	switch hotDispatchOp(c.Op, hotSettleErr) {
	case hotSettleFailedOp:
		errMsg = hotSettleErr.Error()
		// A boot of the box (a resize, an in-place restore) leaves it stopped
		// and still hot-paused, its VM paused in place again: said so, or the
		// control plane's reconciler marks it failed-start and the heartbeat
		// kills the paused VM.
		if hotKeptOps[c.Op] && sbxLabel != "" {
			result = map[string]any{"hotPauseKept": true}
			stateUpdate = map[string]any{"sandboxId": sbxLabel, "state": "stopped", "errorMessage": errMsg}
		}
	case "sandbox.create":
		var p struct {
			SandboxID  string            `json:"sandboxId"`
			CPU        int               `json:"cpu"`
			RamMb      int               `json:"ramMb"`
			DiskGb     int               `json:"diskGb"`
			Gpus       int               `json:"gpus"`
			VsockCid   uint32            `json:"vsockCid"`
			KernelPath string            `json:"kernelPath"`
			RootfsPath string            `json:"rootfsPath"`
			EnvVars    map[string]string `json:"envVars"`
			// Chunked-template materialization: when control plane has chunked the
			// template into S3, it sends the manifest key + expected size so the
			// host-agent can fetch it on demand. Legacy templates leave these
			// empty and rely on rootfsPath being present locally (host-pinned).
			TemplateID    string `json:"templateId,omitempty"`
			ManifestS3Key string `json:"manifestS3Key,omitempty"`
			// Which bucket the manifest lives in. Empty means "use this host's
			// own PT_S3_BUCKET" — the single-bucket behaviour, unchanged. Once
			// a second region exists this is what stops a US host resolving an
			// EU-built manifest key against its own regional bucket and 404ing
			// at materialize.
			ManifestS3Bucket string `json:"manifestS3Bucket,omitempty"`
			TotalSizeBytes   int64  `json:"totalSizeBytes,omitempty"`
			// Create-time network policy. Applied by startVM the moment the TAP
			// exists and BEFORE cloud-hypervisor starts, so a sandbox created
			// with a locked-down policy never had a route out — not even for
			// the duration of its own boot.
			Egress *egresspolicy.Wire `json:"egress,omitempty"`
			// Execution backend, and the org whose storage prefix this sandbox
			// belongs to. Both absent on a CP that predates them, which reads as
			// "microvm" and no host-managed storage — today's behaviour for every
			// row. See cell_s3_gateway.go.
			Runtime string `json:"runtime,omitempty"`
			OrgID   string `json:"orgId,omitempty"`
			// The Worker this cell serves: its folder under the org prefix.
			// Absent (older CP, or a cell created without one) means the org root.
			Worker string `json:"worker,omitempty"`
			// Volume mounts: opened before the boot, attached as disks, and
			// mounted in the guest once it answers (vol_attach.go).
			VolMounts json.RawMessage `json:"volMounts,omitempty"`
			// The control plane applies the mounted reports this completion
			// carries (vol_carry.go). Absent on an older one: each is sent on
			// its own first, as before.
			VolReportsInDone bool `json:"volReportsInDone,omitempty"`
			// false: boot with no live-resize headroom (live_resize.go). Sent
			// for warm-pool builders, whose snapshot every clone inherits.
			// Absent means this host's PT_LIVE_RESIZE decides.
			LiveResize *bool `json:"liveResize,omitempty"`
			// Burst vCPUs (CP sandboxBurstVcpus, cpu_burst.go): the guest boots with
			// this many vCPUs, weighted as cpu and capped at them. Absent = 0 = cpu
			// vCPUs, as before.
			CpuMax int `json:"cpuMax,omitempty"`
			// Scratch disk (scratch_disk.go): made or kept before the boot,
			// attached by startVMAt, mounted at /scratch once the guest answers.
			Scratch *scratchSpec `json:"scratch,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// A redelivered create (agent restart, or past inflightCmds' grace)
		// for a sandbox already running here reports it, and builds nothing
		// over it: see create_admit.go.
		admission := admitCreate(p.SandboxID)
		defer admission.release()
		if admission.verdict == createTracked {
			result, stateUpdate, errMsg = trackedCreateOutcome(p.SandboxID, admission)
			break
		}
		if admission.verdict == createRefused {
			errMsg = "sandbox.create refused: " + admission.reason
			break
		}
		// Armed only for a create that goes on: a redelivered or refused one
		// reports nothing of its own.
		if p.VolReportsInDone && len(p.VolMounts) > 0 {
			volCarryTake = volCarryReports(p.SandboxID)
		}
		noteLiveResizeOptOut(p.SandboxID, p.LiveResize != nil && !*p.LiveResize)
		// Burst vCPUs for this create's cold boot (cpu_burst.go): read by startVMAt,
		// forgotten when the create ends, so no other boot of the sandbox takes it.
		noteBurstAsk(p.SandboxID, p.CpuMax)
		defer noteBurstAsk(p.SandboxID, 0)
		// The create's start trace (createtrace.go), from when the handler got
		// the command; it rides back on this create's completion.
		traceCreateBegin(p.SandboxID, t0)
		defer createTraces.Delete(p.SandboxID)
		// Mark a cold boot in progress for the WHOLE spawn (materialize → clone →
		// boot-ready loop). While set, the cas-warmer pauses and new build heavy-
		// phases hold off so the booting guest's virtio-blk reads aren't starved off
		// a saturated disk queue (the ppwarm-build-during-boot failure, 2026-07-08).
		addBootActive(1)
		defer addBootActive(-1)
		// Volume devices open beside the template check and the rootfs clone
		// (vol_bootasync.go); startVMAt waits for them before the launch. A
		// root volume still opens first, below.
		volShareFromBoot(p.SandboxID, p.VolMounts)
		bootMounts := volParseMounts(p.VolMounts)
		volAsync := volBootPrepAsyncOK(bootMounts)
		if volAsync {
			volPrepareBootAsync(ctx, p.SandboxID, bootMounts)
			defer volDropBootPrepare(p.SandboxID)
		}
		// Chunked-template fetch (no-op if file already present locally or
		// if no manifest was supplied). Runs BEFORE startVM so the existing
		// pre-flight stat check + reflink-clone path see a normal file.
		if p.ManifestS3Key != "" && casMat != nil {
			tMat := time.Now()
			traceMarkAt(p.SandboxID, "materialize.start", tMat)
			// A hot template needs a stat and one manifest HEAD, not a heavy-op
			// slot. Snapshot fetches hold both slots for seconds, and on prod
			// (one day to 2026-10-14) 91 creates waited there p50 8.6 s, max 32 s,
			// for a template already on disk. Only a create that has bytes to
			// move queues; when Fresh says no, the path below is unchanged.
			if casMat.Fresh(ctx, p.ManifestS3Bucket, p.ManifestS3Key, p.RootfsPath, p.TotalSizeBytes) {
				log.Printf("[perf] %s materialize=%dms (template=%s gate=skipped)", p.SandboxID, time.Since(tMat).Milliseconds(), p.TemplateID)
			} else {
				if err := heavyOp(func() error {
					// Bucket from the payload; empty => this host's own (unchanged today).
					return casMat.MaterializeFrom(chunkclass.With(ctx, chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CauseCreate}),
						p.ManifestS3Bucket, p.TemplateID, p.ManifestS3Key, p.RootfsPath, p.TotalSizeBytes)
				}); err != nil {
					errMsg = fmt.Sprintf("template materialize failed: %v", err)
					stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
					volAbandonBootPrepare(p.SandboxID)
					break
				}
				log.Printf("[perf] %s materialize=%dms (template=%s)", p.SandboxID, time.Since(tMat).Milliseconds(), p.TemplateID)
			}
			traceMark(p.SandboxID, "materialize.end")
		}
		// Stash envVars for startVM to fold into the kernel cmdline.
		//
		// A host-managed-storage runtime has its storage settings applied HERE,
		// on top of whatever the caller sent, and the order is the point: the
		// runner reads its configuration from the environment, so a caller-set
		// AWS_* or CELLD_ENDPOINT is an instruction to ignore the gateway that
		// scopes it to its org's prefix. The CP refuses those keys with a 400
		// (src/cellStorage.ts) so the caller is told rather than surprised — but
		// this agent must not DEPEND on that, because a CP too old to refuse is
		// exactly the rollout window where it would matter.
		env := p.EnvVars
		if cellRuntimeManagesStorage(p.Runtime) {
			managed, err := prepareCellStorage(p.SandboxID, p.OrgID, p.Worker)
			if err != nil {
				errMsg = fmt.Sprintf("sandbox.create: cell storage unavailable: %v", err)
				volAbandonBootPrepare(p.SandboxID)
				break
			}
			if env == nil {
				env = map[string]string{}
			} else {
				env = cloneStringMap(env)
			}
			for k, v := range managed {
				env[k] = v
			}
		}
		if env != nil {
			envVarsMu.Lock()
			pendingEnvVars[p.SandboxID] = env
			envVarsMu.Unlock()
		}
		// Volume devices open before the first boot attempt; every attempt's
		// startVM attaches them (vol_attach.go). Opened beside the clone
		// (above), startVMAt waits for them instead.
		if !volAsync {
			if err := volPrepareBoot(ctx, p.SandboxID, bootMounts); err != nil {
				errMsg = fmt.Sprintf("sandbox.create: %v", err)
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
				clearPendingEnv(p.SandboxID)
				break
			}
		}
		// The scratch disk is rebuildable: one that cannot be made leaves the
		// box without /scratch, never without its boot.
		scratchFresh, scratchErr := scratchPrepare(p.SandboxID, p.Scratch)
		if scratchErr != nil {
			log.Printf("[scratch] %s: prepare FAILED: %v (booting without a new scratch disk)", p.SandboxID, scratchErr)
			captureErr(scratchErr, "scratch.prepare", map[string]string{"sandbox": p.SandboxID})
		}
		// Cold-boot the guest, retrying the WHOLE VM bring-up if it doesn't reach
		// vsock-ready in time. The retry is a backstop for a transient cause of
		// "in-VM agent didn't respond": an intermittent CH-v52 virtio/vsock device-activation MISS where the guest
		// kernel finishes early boot (reaches pt-init, registers PF_VSOCK) but the
		// vsock device never becomes usable, so invm-agent's :18047 listener is
		// unreachable and the box hangs for the whole ready timeout. Isolated on
		// prod 2026-07-08: same template/host/config boots in ~1.6s most times but a
		// fraction of cold boots hang; a FRESH CH relaunch (new virtio/vsock init)
		// clears it deterministically — 3 forced relaunches in a row all came up.
		//
		// STAGED, FAST relaunch. A healthy guest answers vsock in ~1.6s; a hung one
		// never will. So the old "2 attempts × the full 30s ready timeout" burned
		// 60s AND still handed comp a dead box when BOTH attempts happened to hit the
		// activation miss (comp's create waits 60s → gives up). Instead give each
		// attempt a SHORT first-boot deadline and take MORE attempts: a transient
		// hang is escaped in seconds, not 30s, so several fresh CH relaunches fit
		// inside the same budget and the odds all of them hit the miss are tiny.
		// Later attempts get a longer deadline so a genuinely slow-but-healthy boot
		// (heavy host load) is never falsely failed. A truly broken guest (corrupt
		// rootfs / kernel panic) fails every attempt and we surface failed-start
		// honestly. Deadlines cap at ~48s total — comfortably under comp's 60s wait.
		attemptDeadlines := coldBootAttemptDeadlines()
		if p.Gpus > 0 {
			d := gpuReadyTimeout(p.Gpus, p.RamMb)
			attemptDeadlines = []time.Duration{d, d}
		}
		guestBootAttempts := len(attemptDeadlines)
		var ip string
		var err error
		var ready bool
		var bootDiag string // precise panic reason scraped from the guest console, if any
		// Suppress an attempt's CH-death → CP failed-start publish while we still
		// have a retry left; the handler publishes the authoritative final state.
		setBootRetrying(p.SandboxID, true)
		for attempt := 1; attempt <= guestBootAttempts; attempt++ {
			chLogOff := chLogSize(jailDirFor(p.SandboxID))
			traceMark(p.SandboxID, "launch")
			ip, err = startVM(p.SandboxID, p.CPU, p.RamMb, p.Gpus, p.DiskGb, p.KernelPath, p.RootfsPath, p.VsockCid, p.Egress)
			traceMark(p.SandboxID, "launched")
			log.Printf("[perf] %s startVM=%dms (attempt %d/%d)", p.SandboxID, time.Since(t0).Milliseconds(), attempt, guestBootAttempts)
			if err != nil {
				// startVM itself failed (bad rootfs/kernel/TAP) — not a vsock stall.
				// These aren't helped by a relaunch on the same inputs; fail now.
				break
			}
			// The root disk is the guest's from the launch: its report goes
			// out now, beside the boot, not after it.
			volReportRootWhileBooting(p.SandboxID)
			// Templates already present across an agent upgrade never pass through
			// post-materialize compaction. The first create is the demand signal:
			// enqueue after its clone so the measured ~4.9 s rewrite never delays
			// this create, while later creates avoid the ~350 ms fragmented reflink.
			_, rootVol := volRootDisk(p.SandboxID)
			if casMat != nil && !rootVol {
				casMat.ScheduleTemplateCompaction(p.TemplateID, p.RootfsPath)
			}
			bootPressure := bootPressureFields(bootVCPUTotal())
			tReady := time.Now()
			ready = waitForGuestReady(p.SandboxID, attemptDeadlines[attempt-1])
			if ready {
				traceMark(p.SandboxID, "guest.ready")
			}
			logWaitGuestReadyPerf(p.SandboxID, time.Since(tReady), time.Since(t0), attempt, guestBootAttempts, bootPressure)
			if ready {
				break
			}
			// Not ready: before teardown wipes the jail, scrape the guest console
			// for a kernel-panic-at-init (the dnah→pt stale-template signature) so
			// the failure reports the real cause instead of the generic timeout.
			if bootDiag == "" {
				vmsMu.Lock()
				if v := vms[p.SandboxID]; v != nil {
					bootDiag = diagnoseGuestBootFailure(v.jailDir)
				}
				vmsMu.Unlock()
			}
			// CH refused a host file (a disk's owner or mode): every relaunch on
			// the same inputs dies the same way, so stop here and say why.
			if denied := chLaunchDenied(jailDirFor(p.SandboxID), chLogOff); denied != "" {
				bootDiag = denied
				stopVM(p.SandboxID)
				log.Printf("[host-agent] %s %s — not relaunching (attempt %d/%d)", p.SandboxID, denied, attempt, guestBootAttempts)
				break
			}
			// Not ready: tear the whole VM down (frees CH+TAP+IP) so the
			// next attempt starts from a clean slate. On the last attempt this is
			// the same teardown the failed-start path always did.
			stopVM(p.SandboxID)
			if attempt < guestBootAttempts {
				log.Printf("[host-agent] %s guest not ready — relaunching (attempt %d/%d failed)", p.SandboxID, attempt, guestBootAttempts)
			}
		}
		setBootRetrying(p.SandboxID, false)
		// Boot loop is done — every attempt re-read the env via peekPendingEnv onto
		// its fresh overlay, so drop the stash now (not on first read, else a
		// retried attempt would boot env-less → daemon 503s forever, never ready).
		clearPendingEnv(p.SandboxID)
		if err != nil {
			volAbortBoot(p.SandboxID)
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if ready {
			markBootReady(p.SandboxID) // exempt from the boot-watchdog: it came up
			// A new sandbox on a copied disk: the template's (or a builder's)
			// machine-id and SSH host keys are replaced before anyone can use
			// them (clone_hygiene.go). Its CRNG booted on its own, so a failure
			// is logged, not fatal. A root volume may be an existing sandbox
			// starting again, so it keeps an identity it already has.
			hygMode := hygieneNewDisk
			if _, rootVol := volRootDisk(p.SandboxID); rootVol {
				hygMode = hygieneAdoptDisk
			}
			_, _ = guestCloneHygiene(p.SandboxID, hygMode)
			// The RX-stall keepalive from the moment the guest answers, not from
			// the next 30 s ensureNetKeepalives sweep. Kortix's first download
			// after a cold boot (a ~40 MB project snapshot from S3) gets its
			// headers and then no body bytes for 12 s on 3-11% of boots, before
			// the sweep reaches the new guest; see startGuestNetKeepalive. Off
			// the critical path, as on the restore paths.
			go startGuestNetKeepalive(p.SandboxID)
			if refused := volAfterBoot(ctx, p.SandboxID, volBootFailCreate); refused != nil {
				// A volume could not be mounted (or the template's agent cannot
				// mount volumes at all): a sandbox created with volumes must not
				// run without them, or its writes land on its rootfs. The result
				// carries the code and the caps the CP records on the template,
				// so a template without support is refused up front next time.
				stopVM(p.SandboxID)
				refused.closeDisks()
				errMsg = refused.Error()
				res := map[string]any{"code": refused.Code, "guestCaps": refused.GuestCaps}
				if refused.mountFailed {
					res["volumeMountFailed"] = true
				}
				result = res
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
				break
			}
			// Finish a create-time transform policy: the nft half was in force
			// before the guest booted, but importing the MITM authority into
			// its trust store needs an agent to talk to. Synchronous on purpose
			// — the sandbox must not be reported running until its policy is
			// entirely in force. A no-op for every policy without a transform,
			// which is all of them unless the caller asked for one.
			syncGuestCA(p.SandboxID)
			// /scratch before the box is reported running, so nothing that
			// routes caches there starts against an empty directory.
			scratchAfterBoot(p.SandboxID, scratchFresh)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
			// The start trace goes back with the completion; nothing reads
			// a successful create's result otherwise.
			traceMark(p.SandboxID, "done")
			if tr := traceCreateEnd(p.SandboxID); tr != nil && result == nil {
				result = map[string]any{"trace": tr}
			}
		} else {
			volAbortBoot(p.SandboxID)
			errMsg = fmt.Sprintf("in-VM agent didn't respond across %d boot attempts", guestBootAttempts)
			if bootDiag != "" {
				errMsg = bootDiag // a kernel-panic-at-init cause beats the generic timeout
			}
			// VM already torn down by the loop above. failed-start row cannot be
			// treated as live by the CP's stale-reap.
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg, "internalIp": ip}
		}

	case "sandbox.exec":
		var p struct {
			SandboxID string   `json:"sandboxId"`
			VsockCid  uint32   `json:"vsockCid"`
			Cmd       []string `json:"cmd"`
			TimeoutMs int      `json:"timeoutMs"`
		}
		// The same target-identity gate as sandbox.delete: the payload id is
		// joined into <dataRoot>/vms/<id>/vsock.sock, so it must be ONE
		// identifier and the one the row names, or the exec lands in another
		// sandbox's guest (host_command_target_linux_test.go).
		if json.Unmarshal(c.Payload, &p) != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil ||
			(c.SandboxID != nil && *c.SandboxID != p.SandboxID) {
			errMsg = "sandbox.exec invalid target identity"
			break
		}
		if p.TimeoutMs == 0 {
			p.TimeoutMs = 30000
		}
		res, err := guestExec(p.SandboxID, p.Cmd, time.Duration(p.TimeoutMs)*time.Millisecond)
		if err != nil {
			errMsg = err.Error()
		} else {
			result = res
		}

	case "sandbox.delete":
		var p struct {
			SandboxID string `json:"sandboxId"`
			VsockCid  uint32 `json:"vsockCid"`
		}
		if json.Unmarshal(c.Payload, &p) != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil ||
			(c.SandboxID != nil && *c.SandboxID != p.SandboxID) {
			errMsg = "sandbox.delete invalid target identity"
			break
		}
		noteLiveResizeOptOut(p.SandboxID, false)
		// Refuse before *any* destructive side effect. stopVM tears down a live
		// VM and can remove its jaildir, so checking only before the final
		// RemoveAll still lets delete interrupt a concurrent backup/create.
		// Leaving the tombstoned directory for a retry/reaper is recoverable;
		// tearing it out from under active work is not.
		//
		// Checked BEFORE the snapshot lifecycle lock as well as after it. A
		// sandbox.start holds that lock across a fetch of up to 30 minutes; a
		// delete that queued behind it would sit there instead of returning the
		// deferral the control plane retries. The second check, under the lock,
		// closes the window in between: a start that took the lock first and has
		// since released it (post-resume steps) is still a command in flight, and
		// a start that arrives after the second check waits on the lock and then
		// finds the jail gone.
		// A drive-mode sync is no reason to wait: the delete commits and
		// closes the mounts itself. Cancel it and give it a moment to let go.
		if volCancelSyncs(p.SandboxID) {
			for deadline := time.Now().Add(5 * time.Second); sandboxBusyElsewhere(p.SandboxID) && time.Now().Before(deadline); {
				time.Sleep(50 * time.Millisecond)
			}
		}
		if sandboxBusyElsewhere(p.SandboxID) {
			errMsg = sandboxDeleteDeferral(p.SandboxID)
			break
		}
		unlockSnapshotLifecycle := lockSnapLifecycle(p.SandboxID)
		defer unlockSnapshotLifecycle()
		if sandboxBusyElsewhere(p.SandboxID) {
			errMsg = sandboxDeleteDeferral(p.SandboxID)
			break
		}
		// Revoke this sandbox's storage credential before anything else, and
		// unconditionally: it costs nothing when there is none, and a credential
		// that outlives its sandbox is one waiting to be inherited by whatever
		// reuses the guest address — the same hazard the peer allowlist has at
		// L2 (see l2iso.go). Placed above the refusal-free part of the teardown
		// so a later failure cannot leave it behind.
		releaseCellS3Identity(p.SandboxID)
		// A stop-snapshot push still running for this sandbox reads a staging
		// clone removeSandboxLocalArtifacts deletes below; stop it now rather
		// than let it upload the rest of the image and then fail
		// (cancelSnapUploadForDelete).
		if cancelSnapUploadForDelete(p.SandboxID) {
			log.Printf("[host-agent] sandbox.delete %s: cancelled its stop-snapshot upload", p.SandboxID)
		}
		// Final commit of every volume mount while the guest can still freeze.
		// A failed one keeps its overlay and keeps retrying through the merge
		// path; the delete itself goes on.
		vmsMu.Lock()
		_, volGuestAlive := vms[p.SandboxID]
		vmsMu.Unlock()
		volFinalCommit(p.SandboxID, volGuestAlive)
		volHoldForTeardown(p.SandboxID)
		// PT_TEARDOWN_YIELD=1 (teardown_yield.go): while VMs are coming up on
		// this host, the TAP, the address and the jail's bytes wait for them.
		yield, yieldWhy := teardownYieldDecide()
		vmT := planDeleteTeardown(p.SandboxID, yield)
		func() {
			// stopVM takes the plan; this forgets it whatever stopVM did.
			defer dropDeleteTeardownPlan(p.SandboxID)
			stopVM(p.SandboxID)
		}()
		clearVMCPUMax(p.SandboxID) // its burst record (cpu_burst.go) goes with it
		if unflushed := volCloseAll(p.SandboxID, true); len(unflushed) > 0 {
			result = map[string]any{"volUnflushed": unflushed}
		}
		// stopVM → teardownVM(keepDisk=false) removes vms/<id> ONLY when the VM
		// is still in the in-memory `vms` map. A STOPPED sandbox isn't in the map
		// (its VCPU is gone; only disk remains), so teardownVM early-returns and
		// leaves vms/<id>/stop-snap/ — the multi-GB stateful memory+rootfs dump —
		// on disk forever. Deleting a large stateful stop-snap was the source of
		// the ~226 GB leak on prod host .121. Force-remove BOTH on-disk homes of a
		// sandbox unconditionally after the (best-effort) VM teardown:
		//   - vms/<id>          : jaildir incl. rootfs.ext4 + stop-snap/ (memory dump)
		//   - snapshots/<id>    : every explicit user/template snapshot for this sbx
		// Idempotent (RemoveAll on a missing path is a no-op) so at-least-once
		// redelivery is safe, and both paths are ID-scoped so a live sandbox's
		// dirs are never touched — the CP only enqueues sandbox.delete for a row
		// it has already stamped deleted_at.
		//
		// ...EXCEPT the last sentence above was FALSE, and it cost a customer's
		// clone. The CP stamps deleted_at when a command times out, not only when
		// work has stopped — reconcileProvisioningRows fires on
		// "in_progress past visibility_timeout" — so a delete legitimately
		// arrives while this host is STILL EXECUTING an earlier command for the
		// same sandbox. Prod 2026-08-11, ams-1:
		//
		//   12:21:16  restore_clone starts
		//   12:24:41  CP times it out -> stamps deleted_at -> enqueues sandbox.delete
		//             -> this line removes vms/<id>/ underneath the running clone
		//   12:29:17  the live clone reads vms/<id>/snap/config.json -> gone
		//
		tFiles := time.Now()
		if p.SandboxID != "" && !strings.ContainsAny(p.SandboxID, "/\\") {
			if yield {
				// The jail leaves vms/ by a rename; jailTrashLoop deletes it when
				// the VMs coming up are done (awaitTeardownTurn). A jail that
				// could not move is removed below as before.
				if err := trashDeletedJail(p.SandboxID, filepath.Join(dataRoot, "vms", p.SandboxID)); err != nil {
					log.Printf("[host-agent] sandbox.delete %s: trash vms/: %v", p.SandboxID, err)
				}
			}
			if err := removeSandboxLocalArtifacts(p.SandboxID); err != nil {
				errMsg = fmt.Sprintf("sandbox.delete deferred: %v", err)
				break
			}
			// Its scratch disk goes with it. Only here: a root-volume STOP
			// also runs removeSandboxLocalArtifacts and must keep it.
			if err := scratchDelete(p.SandboxID, true); err != nil {
				errMsg = fmt.Sprintf("sandbox.delete deferred: %v", err)
				break
			}
		}
		if vmT.tracked {
			net := "inline"
			if vmT.deferred {
				net = "deferred"
			}
			log.Printf("[perf] %s teardown total=%dms kill=%dms net=%dms(%s) files=%dms yield=%s",
				p.SandboxID, time.Since(vmT.start).Milliseconds(), vmT.kill.Milliseconds(), vmT.net.Milliseconds(), net,
				(vmT.files + time.Since(tFiles)).Milliseconds(), yieldWhy)
		}
		stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "deleted"}

	case "sandbox.snapshot":
		var p struct {
			SandboxID    string   `json:"sandboxId"`
			SnapshotID   string   `json:"snapshotId"`
			ScrubEnv     []string `json:"scrubEnv,omitempty"`
			ClearTmp     bool     `json:"clearTmp,omitempty"`
			ClearSSHKeys bool     `json:"clearSshKeys,omitempty"`
			// A durable snapshot (CP snapshotsDurable.ts) outlives its sandbox:
			// recorded in its snap-meta.json, so sandbox.delete keeps its dir.
			Durable bool `json:"durable,omitempty"`
			// "user" for POST /:id/snapshot; absent for a fork's own snapshot,
			// whose clone follows at once and is never warm-captured.
			SnapshotKind string `json:"snapshotKind,omitempty"`
			// CopyRamMb: the RAM a create from this snapshot boots at when it is
			// not the snapshot's own (a burst RAM sandbox's copies boot at its
			// ask: the control plane's diskCopyRam), named only while
			// flags.snapshot_warm_capture is on. Its warm image is captured at it.
			CopyRamMb int `json:"copyRamMb,omitempty"`
			// WarmCapture: is this user snapshot warm-captured? The control
			// plane's answer for its org (snapshotWarmCaptureEnabled); absent
			// from one that predates it: flags.snapshot_warm_capture decides.
			WarmCapture *bool `json:"warmCapture,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// Per-source mutex: parallel /fork calls each post their own
		// sandbox.snapshot command. Without serialization here, two
		// concurrent ch-remote pause calls collide and CH returns
		// "InvalidStateTransition(Paused, Paused)". Keep the critical
		// section to the pause→snapshot→resume cycle inside snapshotVM
		// — a single VM can only be paused by one caller at a time.
		mu, release := snapTemplateLock("snap:" + p.SandboxID)
		mu.Lock()
		res, err := snapshotVM(p.SandboxID, p.SnapshotID, p.ScrubEnv, p.ClearTmp, p.ClearSSHKeys, p.Durable)
		release() // unlock + reap the per-sandbox map entry
		if err != nil {
			errMsg = err.Error()
		} else {
			result = res
			// With warm capture on for its org (warmCapture, else the flag), a memory image of this
			// snapshot's disk, built in the background by a VM of its own
			// (snapshot_warm.go). The user's VM is not touched again.
			if p.SnapshotKind == "user" {
				startWarmCapture(p.SandboxID, p.SnapshotID, p.CopyRamMb, p.WarmCapture)
			}
		}

	case "sandbox.restore":
		var p struct {
			SandboxID  string `json:"sandboxId"`
			SnapshotID string `json:"snapshotId"`
			VsockCid   uint32 `json:"vsockCid"`
			KernelPath string `json:"kernelPath"`
			RootfsPath string `json:"rootfsPath"`
			// restoreVM tears the old TAP down and builds a new one, taking the
			// per-sandbox nft chain with it — same replay contract as
			// sandbox.start. Without this an in-place restore returns a
			// locked-down sandbox to open egress.
			Egress *egresspolicy.Wire `json:"egress,omitempty"`
			// The sandbox's volume mounts, re-pointed at head: the snapshot is
			// the rootfs only, so the restored guest gets its volumes back as
			// fresh devices, the way a cold start does.
			VolMounts json.RawMessage `json:"volMounts,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// restoreVM asks this too, but by then the volumes are closed.
		if err := refuseBuildVMAddress(p.SandboxID, p.SnapshotID); err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "errorMessage": errMsg}
			break
		}
		// THE THIRD DOOR. restoreVM overwrites the live rootfs, so it must not run
		// while the stop's staging clone is still reading it.
		//
		// The audit that preceded this fix called this path safe because restoreVM
		// begins with stopVM(sandboxID) "safe even if not running", and stopVM was
		// assumed to RemoveAll the jaildir. It does not: teardownVM does
		// `v, ok := vms[id]; delete(vms, id); if !ok { return }`, and a STOPPED
		// sandbox is already out of vms[] — its own stopVMKeepDisk removed it. So
		// stopVM returns having touched nothing, and the restore overwrites the
		// rootfs underneath the in-flight clone.
		//
		// #617 made this need a client that ignored the state machine, because the
		// clone finished before the stop returned. Moving staging to the background
		// makes "stop, then restore" the NORMAL sequence, so the same latency win
		// that motivated this change is what turns this into a live hazard.
		//
		// Deliberately NOT added to STAGE_FENCED_OPS: sandbox.restore already
		// carries 900s and restore_from_backup falls through to the 1800s default,
		// both far above the 104s worst measured clone. Adding them would SHORTEN
		// their deadlines — the trap this file's resize_boot note already describes.
		unlockSnapshotLifecycle := lockSnapLifecycle(p.SandboxID)
		defer unlockSnapshotLifecycle()
		if rerr := recoverSnapshotRestoreTransaction(p.SandboxID, filepath.Join(dataRoot, "vms", p.SandboxID)); rerr != nil {
			errMsg = fmt.Sprintf("restore: recover interrupted stop snapshot publication: %v", rerr)
			break
		}
		// restoreVM kills the running guest. Its volumes commit first, while
		// it can still freeze, and close; otherwise the guest's last writes
		// die with it and the old devices stay open behind the new VM.
		if len(volSandboxMounts(p.SandboxID)) > 0 {
			volFinalCommitAndClose(p.SandboxID, true, false)
		}
		volShareFromBoot(p.SandboxID, p.VolMounts)
		restoreMounts := volParseMounts(p.VolMounts)
		if verr := volPrepareBoot(ctx, p.SandboxID, restoreMounts); verr != nil {
			errMsg = fmt.Sprintf("restore: %v", verr)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
			break
		}
		ip, err := restoreVM(p.SandboxID, p.SnapshotID, p.VsockCid, false, "", p.KernelPath, p.RootfsPath, 0, p.Egress)
		if err != nil {
			volAbortBoot(p.SandboxID)
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if !waitForGuestReady(p.SandboxID, guestReadyTimeout()) {
			errMsg = fmt.Sprintf("in-VM agent didn't respond within %s after restore", guestReadyTimeout())
			// KeepDisk, NOT stopVM: this is a STOPPED sandbox being resumed — its
			// jailDir holds the user's rootfs + stop-snap. stopVM would RemoveAll
			// it, turning a transient resume failure into data loss. Kill the
			// half-restored VM, keep the disk so a retried /start can succeed.
			stopVMKeepDisk(p.SandboxID)
			volAbortBoot(p.SandboxID) // the VM is down; its devices never reached the guest
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if refused := volAfterBoot(ctx, p.SandboxID, volBootFailStart); refused != nil && refused.mountFailed {
			// A volume could not be mounted: never run with an empty
			// directory in its place. Same teardown as a guest that never
			// answered; the mounts are parked for the next start.
			stopVMKeepDisk(p.SandboxID)
			refused.closeDisks()
			errMsg = "restore: " + refused.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if herr := reseedReplayedImage(p.SandboxID, p.SnapshotID); herr != nil {
			// A memory snapshot can be restored again and again: each restore
			// would replay the same CRNG output. Same handling as a guest that
			// never answered: keep the disk, refuse the start.
			stopVMKeepDisk(p.SandboxID)
			errMsg = fmt.Sprintf("restore: clone hygiene: CRNG reseed refused: %v", herr)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else {
			// The devices opened at the head the control plane read when it
			// sent the restore, which is older than the final commit above.
			go volPullToHead(p.SandboxID, restoreMounts)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		}

	case "sandbox.clone":
		var p struct {
			SourceSandboxID string `json:"sourceSandboxId"`
			SandboxID       string `json:"sandboxId"`
			SnapshotID      string `json:"snapshotId"`
			VsockCid        uint32 `json:"vsockCid"`
			KernelPath      string `json:"kernelPath"`
			RootfsPath      string `json:"rootfsPath"`
			// The CLONE's own policy (a clone/fork inherits its parent's), keyed
			// on the new sandbox id — the clone gets a brand-new TAP on a freshly
			// allocated IP, so nothing about the parent's chain carries over.
			Egress *egresspolicy.Wire `json:"egress,omitempty"`
			// Memory: a new sandbox from the memory image of the STOPPED source's
			// last stop (POST /:id/fork {memory: true}, memclone.go), not a disk
			// snapshot: the source's processes continue in the clone.
			Memory bool `json:"memory,omitempty"`
			Cpu    int  `json:"cpu,omitempty"`
			// RamMb: a memory clone's guest RAM; on a disk copy, the RAM its
			// cold boot gets in place of the snapshot's (restoreVM diskRamMb).
			RamMb   int               `json:"ramMb,omitempty"`
			EnvVars map[string]string `json:"envVars,omitempty"`
			// WarmRestore: may a disk copy restore its snapshot's warm image?
			// The control plane's answer for the snapshot's org; absent from
			// one that predates it: flags.snapshot_warm_capture decides.
			WarmRestore *bool `json:"warmRestore,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.Memory {
			ip, err := memoryCloneFromStopped(p.SandboxID, p.SourceSandboxID, p.Cpu, p.RamMb, p.EnvVars, p.Egress)
			if err != nil {
				errMsg = err.Error()
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
			} else {
				// restoreCloneFrom returns once the guest answers on its new address
				// with the mandatory clone hygiene done.
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
			}
			break
		}
		// With warm restores on for the snapshot's org (warmRestore, else the flag): the snapshot's warm image, when it has
		// one captured at the cpu, RAM and kernel of the cold boot below
		// (snapshot_warm.go). restoreCloneFrom returns with the guest answering on
		// its new address and the clone hygiene done. A miss, or a warm restore
		// that failed (it cleans up after itself), cold-boots as before.
		if wip, used, why, werr := warmSnapshotClone(p.SandboxID, p.SourceSandboxID, p.SnapshotID, p.KernelPath, p.RamMb, p.Egress, p.WarmRestore); used && werr == nil {
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": wip}
			break
		} else if werr != nil {
			log.Printf("[snapshot-warm] %s: warm restore from %s/%s failed (%v); cold-booting the snapshot's disk", p.SandboxID, p.SourceSandboxID, p.SnapshotID, werr)
		} else if why != "" {
			log.Printf("[snapshot-warm] %s: cold boot of %s/%s: %s", p.SandboxID, p.SourceSandboxID, p.SnapshotID, why)
		}
		// RamMb on a disk copy: the RAM it boots at (restoreVM diskRamMb), named only
		// to an agent that advertises diskCloneRamV.
		ip, ready, err := launchCloneAndWaitReady(p.SandboxID, func() (string, error) {
			return restoreVM(p.SandboxID, p.SnapshotID, p.VsockCid, true, p.SourceSandboxID, p.KernelPath, p.RootfsPath, p.RamMb, p.Egress)
		}, waitForGuestReady)
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if ready {
			// A clone is a new sandbox with its source's disk: new identity.
			// From a memory image (a legacy snapshot) it also resumed the
			// source's CRNG, so there the reseed is required, as on restore_clone.
			if snapshotIsDiskOnly(p.SourceSandboxID, p.SnapshotID) {
				_, _ = guestCloneHygiene(p.SandboxID, hygieneNewDisk)
			} else if _, herr := guestCloneHygiene(p.SandboxID, hygieneSharedImage); herr != nil {
				errMsg = fmt.Sprintf("clone hygiene: CRNG reseed refused, not serving a clone of a memory image: %v", herr)
				stopVM(p.SandboxID)
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
				break
			}
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		} else {
			errMsg = fmt.Sprintf("in-VM agent didn't respond within %s after clone", guestReadyTimeout())
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		}

	case "sandbox.archive":
		// Tar+zstd the sandbox's vms/<id>/ dir → archive/<id>.tar.zst, then
		// upload to S3 (if configured) so cross-host restore works, then
		// remove the local hot dir AND the local archive copy. Sandbox must
		// already be stopped (no live CH). Archive is the
		// "source of truth in object storage" tier.
		var p struct {
			SandboxID string    `json:"sandboxId"`
			SnapRefs  *SnapRefs `json:"snapRefs,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		unlockSnapshotLifecycle := lockSnapLifecycle(p.SandboxID)
		defer unlockSnapshotLifecycle()
		src := filepath.Join(dataRoot, "vms", p.SandboxID)
		// Converge an interrupted stop snapshot publication and drop orphaned
		// restore candidates before the jail is tarred: the archive must never
		// carry a half-published pair, nor a multi-GB candidate nothing will
		// read. Quarantine directories stay in (see prepareJailForCopy).
		archiveExcludes, prepErr := prepareJailForCopy(p.SandboxID, src)
		if prepErr != nil {
			errMsg = fmt.Sprintf("archive: %v", prepErr)
			break
		}
		// NO TARBALL WHEN THE CAS ALREADY HOLDS THESE BYTES.
		//
		// The refs the control plane attached point at the same rootfs, the same
		// guest RAM and the same stop-meta this tar would carry — the sidecar IS
		// the stop-snap trio — except deduplicated against every sandbox built
		// from the same template. Measured over the 7 days to 2026-09-25: 8,628
		// of 10,695 archives (80.7%) already had complete refs when we wrote the
		// duplicate anyway, 17.77 TiB in one week.
		//
		// The control plane only attaches refs while EVERY host advertises
		// UnarchiveRefsWireVersion, so this host does not have to reason about
		// the fleet — it only verifies what it was handed, and refuses to skip
		// on anything it cannot confirm. Both refusals below fall through to the
		// tar, which is the old behaviour exactly.
		//
		// Deliberately AFTER prepareJailForCopy: that converges an interrupted
		// stop-snapshot publication, and skipping before it ran could drop the
		// jail while a half-published pair was still the only complete copy.
		if p.SnapRefs != nil && p.SnapRefs.HasRootfs() && p.SnapRefs.HasMemory() {
			if verr := validateImmutableResumeRefsEnvelope(p.SandboxID, *p.SnapRefs); verr != nil {
				log.Printf("[host-agent] sandbox %s archive: refs rejected (%v) — writing the tarball", p.SandboxID, verr)
			} else if missing := snapRefsMissingFromS3(*p.SnapRefs); missing != "" {
				// The control plane believes; the store decides. A ref that does
				// not resolve now would not resolve at restore either.
				log.Printf("[host-agent] sandbox %s archive: %s — writing the tarball", p.SandboxID, missing)
			} else {
				_ = os.RemoveAll(src)
				// A tarball an earlier, interrupted attempt staged for this box is
				// now dead weight: the refs just verified in S3 are the archive.
				// archiveStagingSweep keeps a tarball with no S3 copy and no jail
				// forever, by design, so nothing else would ever free it. Prod
				// 2026-10-07: 139 of them, 320 GiB across five hosts, all staged
				// during the 2026-09-25..27 archive storm.
				_ = os.Remove(filepath.Join(dataRoot, "archive", p.SandboxID+".tar.zst"))
				releaseStoppedIPHold(p.SandboxID) // the snapshot is off this host; the address must not stay pinned
				log.Printf("[host-agent] sandbox %s archived WITHOUT a tarball (restores from snap_refs generation %s)",
					p.SandboxID, p.SnapRefs.Generation)
				result = map[string]any{"ok": true, "tarballSkipped": true, "generation": p.SnapRefs.Generation}
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "archived"}
				break
			}
		}
		archDir := filepath.Join(dataRoot, "archive")
		_ = os.MkdirAll(archDir, chPerVMPrivateDirPerm())
		archPath := filepath.Join(archDir, p.SandboxID+".tar.zst")
		// Cap concurrent archive+backup so a burst can't saturate the host NIC and
		// stall every S3 upload past its deadline (the 2026-07-21 archive-storm).
		acquireArchiveSlot()
		defer releaseArchiveSlot()
		// In S3 mode the local tar is transient (uploaded, then deleted). Guarantee
		// it's removed on EVERY exit path — a failed upload used to strand it, which
		// filled the disk and fed the storm's disk-pressure trigger.
		if s3Client != nil {
			defer os.Remove(archPath)
		}
		// IDEMPOTENCE: source gone, but S3 already holds this sandbox's archive →
		// this is a REDELIVERY of an archive that already succeeded, not data loss.
		//
		// Without this, the retry runs tar against a directory the first (successful)
		// attempt already removed, fails "Cannot stat: No such file", and
		// reconcileStuckArchive reads that exact string as source-gone and
		// TERMINALIZES the sandbox — deleted_at + "data lost" — while a perfectly
		// good tarball sits in S3. 8 sandboxes were deleted that way (2026-07-14 and
		// 07-27) and had to be restored by hand.
		//
		// Redelivery is normal here: sandbox.archive has maxAttempts 3 and a 1800 s
		// visibility timeout, and an archive queued behind the concurrency gate can
		// exceed it. Reporting success is the truthful answer — the bytes ARE in
		// object storage under this key.
		if _, serr := os.Stat(src); os.IsNotExist(serr) && s3Client != nil {
			key := s3Client.Key("archives", p.SandboxID+".tar.zst")
			ctx3, cancel3 := context.WithTimeout(context.Background(), 30*time.Second)
			size, etag, exists, herr := s3Client.Stat(ctx3, key)
			cancel3()
			verdict := classifyArchiveStat(size, exists, herr)
			if verdict == archivePresent {
				log.Printf("[host-agent] sandbox %s archive already in s3://%s/%s (%d bytes) and source is gone — treating redelivery as done",
					p.SandboxID, s3Client.Bucket(), key, size)
				result = map[string]any{
					"ok": true, "path": archPath, "sizeBytes": size,
					"s3Bucket": s3Client.Bucket(), "s3Key": key, "s3ETag": etag,
				}
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "archived"}
				break
			}
			if verdict == archiveUnknown {
				// The HEAD did not answer (timeout, 5xx, throttle, DNS). Falling
				// through would run tar against a source that is already gone,
				// produce "Cannot stat", and the CP would terminalize the sandbox
				// as data-lost — on the strength of a 10-second HTTP timeout,
				// while the tarball sits intact in the bucket. An unanswered
				// question is not a negative existence proof, so fail the command
				// instead: a non-"cannot stat" error converges the row back to
				// 'stopped' and the archive is retried.
				errMsg = fmt.Sprintf("archive s3 head: could not determine whether s3://%s/%s exists: %s",
					s3Client.Bucket(), key, scrubDataLostMarker(herr))
				break
			}
			// archiveAbsent: object storage answered and holds nothing → genuinely
			// gone. Fall through so tar produces the "Cannot stat" the CP
			// terminalizes on; that path is still correct.
		}
		// After the idempotence check above, which is cheap and must still report a
		// redelivered archive that already landed: failing it would revert a row
		// whose local files are gone to 'stopped'.
		if err := offloadExpiredOnSlot(c); err != nil {
			errMsg = fmt.Sprintf("archive s3 upload: %v", err)
			break
		}
		// A per-VM CH uid (ch_pervm_uid.go) this host no longer runs is root's
		// again before the jail leaves: its number may be a live VM's elsewhere.
		chUIDNormalizeTree(filepath.Join(dataRoot, "vms", p.SandboxID))
		// nice + idle-ionice + bounded zstd threads so archiving a stopped box can't
		// CPU-starve serving VMs co-resident on the host (see backup path / RC-4).
		out, err := exec.Command("nice", archiveTarArgs(archPath, filepath.Join(dataRoot, "vms"), p.SandboxID, archiveExcludes)...).CombinedOutput()
		if err != nil {
			errMsg = fmt.Sprintf("archive tar: %v: %s", err, string(out))
			break
		}
		// The source jaildir is deleted below, so this tarball becomes the ONLY
		// copy of a customer's sandbox. Prove it is readable BEFORE that.
		//
		// tar's exit code is not enough, and neither is `zstd -t`: zstd verifies
		// the COMPRESSED FRAME, not the tar inside it. A short tar compressed
		// faithfully passes `zstd -t` and fails only years later, on restore.
		// That is not hypothetical — prod 2026-07-27, a Kortix sandbox:
		//     unarchive tar: exit status 2: tar: Unexpected EOF in archive
		// The S3 object was intact (8.5 GB, 127-part multipart, no upload error);
		// the tar inside it was short. The source was long gone, so the customer's
		// data went with it.
		//
		// Listing the archive is the cheapest check that actually reads the tar
		// structure and so sees a missing end-of-archive marker. Measured on this
		// hardware with 2 GiB of incompressible data: create 1.79s, `zstd -t`
		// 0.54s, this 1.32s. Paying ~74% of the create cost to never silently
		// destroy a sandbox is not a close call.
		if verr := verifyArchiveReadable(archPath); verr != nil {
			errMsg = fmt.Sprintf("archive verify: %v", verr)
			// Deliberately NOT removing archPath: a corrupt tarball is still
			// evidence, and the staging sweep only reclaims one whose bytes are
			// provably safe elsewhere. The source jaildir is untouched, so the
			// sandbox is recoverable — a retry re-tars it.
			break
		}
		fi, _ := os.Stat(archPath)
		var s3Key string
		var s3ETag string
		if s3Client != nil {
			s3Key = s3Client.Key("archives", p.SandboxID+".tar.zst")
			t0 := time.Now()
			uctx, ucancel, derr := offloadUploadContext(c, time.Now())
			if derr != nil {
				errMsg = fmt.Sprintf("archive s3 upload: %v", derr)
				break
			}
			etag, n, uerr := s3Client.Upload(uctx, archPath, s3Key)
			ucancel()
			if uerr != nil {
				errMsg = fmt.Sprintf("archive s3 upload: %v", uerr)
				break
			}
			// A short PUT that still returns 200 would leave S3 holding less than
			// we verified. Compare against the file we actually checked.
			if fi != nil && n != fi.Size() {
				errMsg = fmt.Sprintf("archive s3 upload: wrote %d bytes, local archive is %d", n, fi.Size())
				break
			}
			s3ETag = etag
			log.Printf("[host-agent] sandbox %s archive uploaded to s3://%s/%s (%d bytes, %dms)",
				p.SandboxID, s3Client.Bucket(), s3Key, n, time.Since(t0).Milliseconds())
			// Cross-host: with S3 holding the master copy, drop the local
			// archive too — keeps host disk usage proportional to active
			// sandboxes only. unarchive will re-fetch on demand.
			_ = os.Remove(archPath)
		}
		result = map[string]any{
			"ok": true, "path": archPath,
			"sizeBytes": func() int64 {
				if fi != nil {
					return fi.Size()
				}
				return 0
			}(),
			"s3Bucket": func() string {
				if s3Client != nil {
					return s3Client.Bucket()
				}
				return ""
			}(),
			"s3Key":  s3Key,
			"s3ETag": s3ETag,
		}
		_ = os.RemoveAll(src)
		releaseStoppedIPHold(p.SandboxID) // the snapshot is off this host; the address must not stay pinned
		log.Printf("[host-agent] sandbox %s archived (local=%s s3Key=%s)", p.SandboxID, archPath, s3Key)
		stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "archived"}

	case "sandbox.unarchive":
		// Reverse: extract archive/<id>.tar.zst back into vms/<id>/. If the
		// local copy is missing AND we have an s3 key, fetch from S3 first —
		// that's how a different host (re-scheduled by the control plane
		// after the original host went away) can restore the same sandbox.
		var p struct {
			SandboxID string    `json:"sandboxId"`
			S3Key     string    `json:"s3Key,omitempty"`
			SnapRefs  *SnapRefs `json:"snapRefs,omitempty"`
			// The box's shape, for a DISK-ONLY restore (unarchive_disk_only.go)
			// whose archived stop-meta predates cpu/ram_mb/cid: its cold boot
			// needs them. Absent on an older CP, which never sends disk-only refs.
			Cpu      int    `json:"cpu,omitempty"`
			RamMb    int    `json:"ramMb,omitempty"`
			VsockCid uint32 `json:"vsockCid,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		jailDir := filepath.Join(dataRoot, "vms", p.SandboxID)
		keptLocal, err := runSandboxUnarchive(p.SandboxID, jailDir, func() error {
			// A DISK-ONLY generation: the control plane dropped this archive's
			// guest-RAM image (flags.archive_drop_memory). Materialize the rootfs
			// and the stop metadata over the CAS, as a disk-only stop; the start
			// that follows cold-boots it. Same shared CAS path, same staged
			// publication, same tarball fallback on any refusal.
			if unarchiveRefsMode(p.SnapRefs) == unarchiveFromDiskOnly {
				refs := *p.SnapRefs
				refs.coldBoot = diskOnlyShape{Cpu: p.Cpu, RamMb: p.RamMb, Cid: p.VsockCid}
				if verr := validateDiskOnlyResumeRefsEnvelope(p.SandboxID, refs); verr != nil {
					log.Printf("[host-agent] sandbox %s unarchive: disk-only refs rejected (%v) — falling back to the tarball", p.SandboxID, verr)
				} else {
					fctx, fcancel := context.WithTimeout(chunkclass.With(context.Background(), chunkclass.Labels{Cause: chunkclass.CauseUnarchive}), 30*time.Minute)
					derr := downloadVMDirFromS3WithLifecycle(fctx, p.SandboxID, jailDir, refs, true, true, false)
					fcancel()
					if derr == nil {
						log.Printf("[host-agent] sandbox %s unarchived DISK-ONLY from snap_refs generation %s (memory image dropped; the start cold-boots the disk)", p.SandboxID, refs.Generation)
						return nil
					}
					log.Printf("[host-agent] sandbox %s disk-only unarchive from snap_refs failed (%v) — falling back to the tarball", p.SandboxID, derr)
				}
			}
			// PREFER THE CAS. The refs point at the same stop-snap the tarball
			// carries — rootfs, guest RAM, and the sidecar that holds
			// stop-meta.json — except deduplicated against every other sandbox
			// built from the same template. Measured on prod 2026-09-25: 815.1
			// TiB of logical snap_refs + templates occupy 60.4 TiB of chunks,
			// 13.5x, while prod/archives is 71.7 TiB of tar.zst that dedups
			// against nothing because compressing before chunking destroys the
			// shared bytes the chunker exists to find.
			//
			// Same call the cross-host /resume and /migrate already make, with
			// the lifecycle lock held — runSandboxUnarchive took it above, which
			// is why lifecycleHeld is true here as it is there.
			//
			// FALLS BACK to the tarball on any refusal, and that fallback is
			// load-bearing until the control plane's reaper is enabled: a failed
			// fetch is staged and validated before it is published, so it never
			// reaches the live stop-snap directory and the tar below still sees
			// a clean jail. Once a tarball has been reaped there is nothing to
			// fall back to, which is why the reaper verifies each sandbox first
			// and refuses the whole fleet until every host advertises
			// UnarchiveRefsWireVersion.
			//
			// NOT under heavyOpsGate here: downloadVMDirFromS3WithLifecycle takes
			// its own slot, and the gate is not reentrant. Holding one slot while
			// asking for another deadlocks the host as soon as two unarchives
			// overlap (gate capacity 2), and every create, resume fetch and
			// unarchive queued behind them waits forever (prod 2026-09-26).
			if unarchiveRefsMode(p.SnapRefs) == unarchiveFromFullRefs {
				if verr := validateImmutableResumeRefsEnvelope(p.SandboxID, *p.SnapRefs); verr != nil {
					log.Printf("[host-agent] sandbox %s unarchive: refs rejected (%v) — falling back to the tarball", p.SandboxID, verr)
				} else {
					fctx, fcancel := context.WithTimeout(chunkclass.With(context.Background(), chunkclass.Labels{Cause: chunkclass.CauseUnarchive}), 30*time.Minute)
					derr := downloadVMDirFromS3WithLifecycle(fctx, p.SandboxID, jailDir, *p.SnapRefs, true, true, false)
					fcancel()
					if derr == nil {
						log.Printf("[host-agent] sandbox %s unarchived from snap_refs over the CAS (no tarball read)", p.SandboxID)
						return nil
					}
					log.Printf("[host-agent] sandbox %s unarchive from snap_refs failed (%v) — falling back to the tarball", p.SandboxID, derr)
				}
			}
			// Gate the S3 download + tar extract — the failover unarchive storm vector.
			acquireHeavyOp()
			defer releaseHeavyOp()
			archPath := filepath.Join(dataRoot, "archive", p.SandboxID+".tar.zst")
			if _, err := os.Stat(archPath); err != nil {
				if s3Client == nil || p.S3Key == "" {
					return fmt.Errorf("archive not found locally and no s3 key: %s", archPath)
				}
				t0 := time.Now()
				s3Ctx, s3Cancel := s3RestoreCtx(ctx)
				n, derr := s3Client.Download(s3Ctx, p.S3Key, archPath)
				s3Cancel()
				if derr != nil {
					return fmt.Errorf("archive s3 download: %w", derr)
				}
				log.Printf("[host-agent] sandbox %s archive fetched from s3://%s/%s (%d bytes, %dms)",
					p.SandboxID, s3Client.Bucket(), p.S3Key, n, time.Since(t0).Milliseconds())
			}
			_ = os.MkdirAll(filepath.Join(dataRoot, "vms"), 0755)
			// background=false: this is the tarball-fallback path of a user
			// resuming an archived box — a human is waiting on the extract. It must
			// run at near-full speed (best-effort I/O, all-core decompress), NOT the
			// idle throttle. The 2026-10-13 idle-I/O change left this at idle ionice,
			// which a co-resident guest boot starves — ~100s vs ~10s (2026-10-14).
			out, err := exec.Command("nice", restoreTarArgs(archPath, filepath.Join(dataRoot, "vms"), false)...).CombinedOutput()
			if err != nil {
				return fmt.Errorf("unarchive tar: %v: %s", err, string(out))
			}
			// tar kept the archiving host's uid numbers. One that is a per-VM CH
			// uid (ch_pervm_uid.go) may be a live VM's here: root's until launch.
			chUIDNormalizeTree(jailDir)
			return nil
		})
		if err != nil {
			errMsg = err.Error()
			break
		}
		if !reserveStoppedIPFromJail(p.SandboxID, jailDir) {
			// Expected when this address is already live/in-flight. The later
			// sandbox.start refuses rather than double-allocating, and the CP can
			// relocate from the preserved S3 snapshot.
			log.Printf("[host-agent] sandbox %s unarchived without an IP hold (no valid stop-meta or address already occupied)", p.SandboxID)
		}
		// Keep the local copy as a hot cache — next archive cycle can re-use
		// it if nothing changed. S3 is the master, this is just convenience.
		result = map[string]any{"ok": true}
		log.Printf("[host-agent] sandbox %s unarchive complete (kept local snapshot=%t)", p.SandboxID, keptLocal)

	case "sandbox.backup":
		// Continuous filesystem backup of a *running* sandbox.
		//
		// We pause the VM via ch-remote (tens of ms), reflink-copy rootfs.ext4
		// (O(1) on XFS), resume, then tar+zstd the copy and ship it to S3.
		// Sandbox is back to serving requests before the upload starts.
		//
		// Why filesystem-only and not CH snapshot+memory: CH 51.1 vsock
		// devices don't survive snapshot/restore reliably — the in-VM
		// agent's listener silently goes deaf after restore even though the
		// process is up. File-level backup is what most agent workloads
		// actually need (durable disk; throw-away RAM) and it restores
		// reliably via a fresh boot path.
		var p struct {
			SandboxID string `json:"sandboxId"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if s3Client == nil {
			errMsg = "sandbox.backup needs PT_S3_* configured (no point taking a backup that can't survive host loss)"
			break
		}
		vmsMu.Lock()
		v, ok := vms[p.SandboxID]
		vmsMu.Unlock()
		if !ok || v.apiSock == "" {
			errMsg = fmt.Sprintf("sandbox %s not running on this host", p.SandboxID)
			break
		}
		// ONE BACKUP PER SANDBOX AT A TIME, and the ordering here is the whole fix.
		// Every staging path under backups/ is keyed on the sandbox id alone, while
		// inflightCmds — the agent's only duplicate guard — is keyed on the COMMAND
		// id, so two command rows for one sandbox sail straight past it and collide
		// on disk. Prod node-1 2026-08-29: two sandbox.backup commands 69s apart,
		// backup N's cleanup defer unlinking backups/<id>.meta.json while backup N+1
		// was mid-tar on the same path ("tar: <sbx>.meta.json: Cannot stat: No such
		// file or directory").
		//
		// TAKEN HERE, before acquireArchiveSlot(): a wait for this lock must never be
		// a wait taken while holding one of the host's two archive slots, or one
		// sandbox's duplicate command stalls every OTHER sandbox's backup and archive
		// on the box. See backupStagingLocks for why an in-process mutex is the
		// complete answer and per-command staging directories are not.
		//
		// REGISTERED BEFORE THE CLEANUP DEFER, so LIFO unwinding at handle()'s return
		// runs cleanup → releaseArchiveSlot → unlock. That is the property that
		// matters: backup N+1 cannot touch backups/<id>.* until backup N's cleanup has
		// finished — including when that cleanup only fires after the completion
		// POST's retry loop (4 attempts, 30s deadline each), which is exactly the
		// window the incident fell into.
		stagingLock := getBackupStagingLock(p.SandboxID)
		stagingLock.Lock()
		defer stagingLock.Unlock()
		bkDir := filepath.Join(dataRoot, "backups")
		// CHECKED. This was `_ = os.MkdirAll(bkDir, 0o755)`, and discarding the error
		// did not make the backup work — it made the failure lie. With no staging
		// directory the reflink below cannot create its destination, so cp fails, and
		// the operator is handed the cpErr diagnosis: "reflink unavailable … the data
		// root must be on a reflink-capable filesystem (XFS reflink=1)". That sends
		// whoever reads it to check mkfs options on a host whose filesystem is fine,
		// when the actual fault is a full disk, a read-only remount, or a permissions
		// change under dataRoot. Name the directory and the real errno instead.
		if mkErr := os.MkdirAll(bkDir, chPerVMPrivateDirPerm()); mkErr != nil {
			errMsg = fmt.Sprintf("backup staging dir %s: %v", bkDir, mkErr)
			break
		}
		// HEADROOM FLOOR, before the reflink clone and before an archive slot is
		// taken. The clone shares blocks only until the guest overwrites them, and
		// the tar.zst is new bytes outright, so staging a backup on a disk at the
		// floor spends the room running guests need for their own writes (node-6
		// 2026-09-16: a guest whose writes hit StorageFull at 100% came back with
		// ext4 damage no later backup could get past). Deferred, not failed hard:
		// the next due cycle retries once the disk has room.
		if herr := dataDiskHeadroomErr(allocatedBytes(filepath.Join(v.jailDir, "rootfs.ext4")), "backup "+p.SandboxID); herr != nil {
			// Logged here because the page gate below keeps it out of captureErr,
			// which is otherwise the only journal line a failed command gets.
			log.Printf("[backup] %s", herr)
			errMsg = herr.Error()
			break
		}
		stagingRootfs := filepath.Join(bkDir, p.SandboxID+".rootfs.ext4")
		liveRootfs := filepath.Join(v.jailDir, "rootfs.ext4")
		metaPath := filepath.Join(bkDir, p.SandboxID+".meta.json")
		bkPath := filepath.Join(bkDir, p.SandboxID+".tar.zst")
		// Cap concurrent archive+backup (shared gate) — a burst of captures must not
		// saturate the NIC and stall every S3 upload past its deadline (2026-07-21).
		acquireArchiveSlot()
		defer releaseArchiveSlot()
		if err := offloadExpiredOnSlot(c); err != nil {
			errMsg = fmt.Sprintf("backup s3 upload: %v", err)
			break
		}
		// Local staging (reflink rootfs copy + tar + meta) is always transient (S3 is
		// the store). A failed upload used to strand the multi-GB rootfs copy here,
		// filling disk — always clean it up on exit.
		defer func() { os.Remove(stagingRootfs); os.Remove(metaPath); os.Remove(bkPath) }()

		// THE CONSISTENCY POINT. Best-effort sync inside the guest to flush dirty
		// pages, so the clone taken below lands on a settled filesystem. This is
		// what makes the backup crash-consistent; the pause that used to follow
		// never added to it. guestSendRaw is short-deadline so a flaky agent
		// doesn't block backup.
		// ...AND ITS FAILURE MUST BE VISIBLE. This was `_ = guestSendRaw(...)`.
		//
		// The 2026-08-15 incident report could not answer whether this call
		// succeeded — "the investigation does not prove that the guest
		// prep_snapshot call succeeded" — because discarding the error made it
		// UNPROVABLE. A 5s deadline against a busy guest fails silently, the
		// backup proceeds, and the image degrades from crash-consistent to
		// arbitrary with nothing in any log or column to say so. Whether that
		// produced the 173 ext4 errors on sbx_01M01G0HVSYN8VZ6T4FFSKTBY8 is
		// still unproven, and it stays unproven for as long as we cannot see it.
		//
		// TestGuestIsFlushedBeforeTheClone already pins that this call precedes
		// the clone. Ordering was never the risk: a call that runs and fails
		// looks identical to one that runs and works.
		//
		// Still non-fatal. A backup taken without a flush is worth far more than
		// no backup — the fleet loses a host every 7-10 days — so this records
		// the degradation rather than refusing. `noFlush` rides the result into
		// host_commands so the control plane can find every image taken without
		// a consistency point, which is the query the incident needed and did
		// not have.
		noFlush := false
		if perr := guestSendRaw(p.SandboxID, map[string]any{"op": "prep_snapshot"}, 5*time.Second); perr != nil {
			noFlush = true
			log.Printf("[backup] %s: prep_snapshot FAILED (%v) — taking the clone anyway, but this image is "+
				"NOT crash-consistent: the guest was not flushed and its dirty pages and in-flight metadata "+
				"are captured mid-update. Restoring it may need an fsck repair (see the restore gate).", p.SandboxID, perr)
		}

		// NO PAUSE. The VM keeps running through the whole backup.
		//
		// The pause existed to stop the guest writing MID-COPY and producing a
		// torn image. It never had to: cp --reflink=always issues the FICLONE
		// ioctl, which XFS performs under the inode lock, so the clone is atomic
		// — a concurrent guest write lands wholly before or wholly after it, and
		// cannot tear it. The freeze was protecting against something the ioctl
		// already prevents.
		//
		// What it cost: reflink is O(extents), not O(1), so on a fragmented
		// 60 GiB rootfs the "instant" operation ran 6s idle and 25-51s under
		// load — and every millisecond was a live customer VM frozen and
		// answering nothing. Kortix 2026-08-10: 345,753ms on one sandbox, App
		// serving Cloudflare 502s throughout; 603.7 sandbox-minutes across 24h.
		//
		// The guest is still flushed first (prep_snapshot above), so the image is
		// crash-consistent: exactly what a power cut produces, which is what
		// ext4's journal replays on mount. That is the standard guarantee for VM
		// backups, and it is what this backup already provided — the pause never
		// upgraded it, because the guest could have dirty pages either way.
		//
		// backupPauseGate is KEPT: reflink is still O(extents) and four at once
		// still contend for the same disk. It no longer bounds downtime, it
		// bounds I/O storms.
		//
		// AND IT IS NOT ENOUGH ON ITS OWN, which is the 2026-08-14 finding. This
		// gate is private to the backup, so it bounded backups against each other
		// and against nothing else; cloneGate(4) bounded spawns against each other
		// and against nothing else. The two are disjoint, six more sites had no
		// gate at all, and all of them reflink the SAME XFS. Hence runReflink,
		// which is the host's one bound on that filesystem — held INSIDE this
		// gate, as BACKGROUND, because a backup is hourly maintenance whose guest
		// keeps running throughout (#596) and a customer waiting on a spawn is not.
		// The measurement that forced it: during the 03:00 burst a backup's own
		// reflink — gate wait excluded, so pure work — ran 200.8 / 161.9 / 128.2 /
		// 128.0 / 115.8 / 97.3 s against a p50 of 37.5 s idle, every one of them
		// inside a stretch where queued creates were completing at zero per second.
		//
		// THE OTHER HALF OF THE CONSISTENCY POINT (2026-08-20). prep_snapshot's
		// `sync` above makes the filesystem consistent AT THAT INSTANT. The clone
		// happens later — after the reply crosses vsock, after this gate, after
		// the host-wide reflink gate — and the guest runs throughout, so the
		// image captured is the filesystem at T+Δ, not at the synced point T.
		//
		// FICLONE's atomicity was read as covering that. It does not: atomicity
		// is a property of the BLOCKS and only promises the image is not TORN.
		// Whether ext4's metadata is self-consistent at the instant taken is a
		// different question, and mid-update it is not — an inode can be live in
		// the inode bitmap before the directory entry naming it is written. That
		// is precisely what came back on restore that night:
		//
		//   Unattached inode 393742 ~ Connect to /lost+found? yes
		//   Inode 393742 ref count is 2, should be 1
		//   Block bitmap differences: -1697349 +(1697350--1697351)
		//
		// and why journal replay could not repair it. The backup that produced it
		// recorded "noFlush": false — the flush ran and succeeded. Flushing was
		// never the missing half; holding still was.
		//
		// So the guest is FROZEN across the copy (FIFREEZE quiesces the fs and
		// blocks new writes until FITHAW), and the freeze is taken inside the
		// admit hook — once both gates are held and immediately before cp — so it
		// never spends its deadline queueing.
		//
		// STRICTLY BOUNDED, because the copy is not always quick: reflink is
		// O(extents), and this host has recorded 345,753 ms on a fragmented
		// rootfs. Freezing for that long would re-create the exact outage #596
		// removed the VM pause to end. The guest therefore thaws itself after
		// freezeHoldMs whatever happens to us, and a copy that outruns that
		// deadline simply finishes unfrozen — no worse than every backup taken
		// before this change, and recorded rather than silent.
		backupPauseGate <- struct{}{}
		t0 := time.Now()
		var tFreeze time.Time
		froze := false
		// The answer timed out: the guest may still have frozen after that,
		// and nobody would thaw it before its watchdog.
		mayBeFrozen := false
		cpOut, _, _, cpErr := runReflinkAdmitted("backup "+p.SandboxID, true, func() {
			// Measured from BEFORE the request goes out: the guest's own deadline
			// starts later than this, so held < freezeHoldMs proves the watchdog
			// had not fired. The other direction would be a guess.
			tFreeze = time.Now()
			if ferr := guestFsFreezeOp(p.SandboxID, map[string]any{
				"op": "fs_freeze", "freeze_timeout_ms": freezeHoldMs,
			}, 5*time.Second); ferr != nil {
				// Old guests answer "unknown op" and land here, which is the
				// rollout path: the backup proceeds exactly as it did before.
				//
				// if/else rather than an early return, deliberately: this closure
				// runs inside the backupPauseGate's held window, and
				// TestGateIsReleasedOnEveryExit forbids any `return` in there —
				// a guard that caught a real slot leak by mutation testing. It
				// cannot tell a closure's return from the handler's, and the
				// answer to that is to not write one, not to teach the guard
				// about closures.
				log.Printf("[backup] %s: fs_freeze FAILED (%v) — cloning without a freeze; this image "+
					"is only as consistent as the moment it happens to be taken at, and may need an "+
					"fsck repair on restore", p.SandboxID, ferr)
				mayBeFrozen = errors.Is(ferr, os.ErrDeadlineExceeded)
			} else {
				froze = true
			}
		}, "cp", "--reflink=always", liveRootfs, stagingRootfs)
		freezeHeldMs := int64(0)
		freezeExpired := false
		if froze {
			freezeHeldMs = time.Since(tFreeze).Milliseconds()
			freezeExpired = freezeHeldMs >= freezeHoldMs
			// Unconditional, and before the error checks below: a guest left
			// frozen cannot write, and the watchdog is a backstop, not a plan.
			if terr := guestFsFreezeOp(p.SandboxID, map[string]any{"op": "fs_thaw"}, 5*time.Second); terr != nil {
				log.Printf("[backup] %s: fs_thaw FAILED (%v) — the guest's own %dms watchdog is now the "+
					"only thing that will unblock its writes", p.SandboxID, terr, freezeHoldMs)
			}
			if freezeExpired {
				log.Printf("[backup] %s: the clone outran the %dms freeze (held %dms) — the guest thawed "+
					"itself part-way through, so this image is NOT known-consistent", p.SandboxID, freezeHoldMs, freezeHeldMs)
			}
		} else if mayBeFrozen {
			// The guest serialises freeze and thaw, so this waits for a
			// freeze still in progress there and then ends it.
			if terr := guestFsFreezeOp(p.SandboxID, map[string]any{"op": "fs_thaw"}, freezeHoldMs*time.Millisecond); terr != nil {
				log.Printf("[backup] %s: fs_thaw after the timed-out fs_freeze FAILED (%v) — the guest's own "+
					"%dms watchdog thaws it", p.SandboxID, terr, freezeHoldMs)
			}
		}
		var ferr error
		if cpErr == nil {
			// The clone is offline after cp returns. Keep the backup-only serial
			// gate through its integrity pass; repairBackupRootfs also admits the
			// scan as background work through the shared data-root gate.
			_, ferr = repairBackupRootfs(stagingRootfs)
		}
		<-backupPauseGate
		if errors.Is(cpErr, errReflinkBusy) {
			// A DIFFERENT DIAGNOSIS from the one below, and they used to read
			// identically. This host can reflink; it is saturated. The backup is
			// re-enqueued (sandbox.backup carries maxAttempts 3) and the customer
			// sees nothing, because the guest never stopped running.
			errMsg = cpErr.Error()
			break
		}
		if cpErr != nil {
			// A clone whose source rootfs is gone is the sandbox being torn down
			// mid-backup, not a filesystem that cannot reflink. backupCloneFailureMsg
			// returns the benign subject-gone wording in that case so it stops paging
			// on-call; a real reflink failure keeps its diagnosis and still pages.
			errMsg = backupCloneFailureMsg(p.SandboxID, liveRootfs, cpErr, cpOut)
			break
		}
		// A structural refusal reports ONCE, through the command failure below.
		// This used to ALSO captureErr 'backup-fsck-rejected' here — two error
		// events per refusal, and on 2026-08-21 the pair fired every reconciler
		// cycle for one unfreezable guest until Better Stack called it a spike.
		if errors.Is(ferr, errFsckTimedOut) {
			// The check did not finish, so it is neither a refusal nor damage
			// to repair at the next cold boot: this backup fails, the next
			// one tries again.
			errMsg = fmt.Sprintf("backup rootfs integrity check: %v", ferr)
			break
		}
		if ferr != nil {
			// Name the capture's consistency in the refusal, because it decides
			// who needs to hear about it. An UNFROZEN capture (old guest agent,
			// or a freeze the clone outran) is a torn instant of a moving
			// filesystem — FICLONE is atomic per block, not across the file —
			// so tripping the gate is an expected roll of the dice that the
			// next attempt re-rolls: every observed case on 2026-08-21/22
			// uploaded clean on retry. That refusal is a quiet retry, not a
			// page (see isSelfHealingCaptureRefusal). A FROZEN capture that
			// trips the gate is the opposite: the filesystem was quiesced, so
			// the corrections are real damage, and it must keep paging.
			if !froze || freezeExpired {
				errMsg = fmt.Sprintf("%s%v", unfrozenCaptureRefusalPrefix, ferr)
			} else {
				errMsg = fmt.Sprintf("%s%v", frozenCaptureRefusalPrefix, ferr)
				// The damage is on the disk itself; make the next stop/start
				// cycle the one that repairs it (rootfs_repair.go).
				noteRootfsDamage(v.jailDir, ferr.Error())
			}
			break
		}
		cloneMs := time.Since(t0).Milliseconds()
		// A SLOW CLONE IS NOT AN INCIDENT ANY MORE, so this LOGS and does not page.
		//
		// It paged when the clone held the VM paused: every millisecond was a
		// customer frozen, so 60s was an outage. #596 removed the pause. Now the
		// guest runs throughout, the backup still completes and uploads, and the
		// only cost is that the next backup on this host waits for the gate.
		//
		// Leaving it as captureErr paged repeatedly on healthy behaviour —
		// 107,082ms and 154,027ms and 158,389ms on 2026-08-11, every one of them
		// a backup that SUCCEEDED with zero customer impact, most of them during
		// a host roll (an agent restart re-adopts 20-30 VMs and triggers catch-up
		// backups plus CAS traffic on the same disk). That is precisely the
		// alert-spam that gets a channel muted, and a muted channel is how the
		// next real outage goes unnoticed.
		//
		// The customer-meaningful failure is a backup that does not COMPLETE, and
		// that already reports through errMsg on every failure path below. Clone
		// duration is a disk-contention diagnostic, so it is logged at a level
		// that keeps it greppable and stops it waking anyone.
		if cloneMs > 60000 {
			log.Printf("[host-agent] sandbox %s slow backup reflink: %dms (VM was NOT paused; "+
				"disk contention, not downtime — the backup still completes)", p.SandboxID, cloneMs)
		}

		// Tar+zstd the staged rootfs alongside a tiny meta.json so the
		// restore knows which template to fresh-boot against.
		metaJSON, merr := json.Marshal(map[string]any{
			"sandboxId":  p.SandboxID,
			"vsockCid":   v.vsockCid,
			"capturedAt": time.Now().UTC().Format(time.RFC3339Nano),
			"format":     "rootfs+meta-v1",
		})
		if merr != nil {
			errMsg = fmt.Sprintf("backup meta: %v", merr)
			break
		}
		// CHECKED. This was `_ = os.WriteFile(...)`, and discarding the error did
		// not make the backup succeed — it moved the failure somewhere that could
		// not explain itself. tar then ran against a file that was never written
		// and the operator got:
		//
		//   backup tar: exit status 2: tar: <id>.meta.json: Cannot stat:
		//   No such file or directory
		//
		// which names the symptom and hides the cause. Observed in dev
		// 2026-08-29 on a sandbox that had been DELETED while its backup was in
		// flight: the teardown removed the directory out from under this write,
		// the error went in the bin, and the next thing anyone saw was tar
		// failing on a missing path.
		//
		// Reporting the real error also lets the control plane classify it: a
		// vanished sandbox is an expected race (see cmd_failed_benign), a full
		// disk is not, and they are indistinguishable once this is discarded.
		if werr := os.WriteFile(metaPath, metaJSON, 0o644); werr != nil {
			errMsg = fmt.Sprintf("backup meta write %s: %v", metaPath, werr)
			break
		}
		// Tars the staged rootfs + meta AND proves the result is readable before we
		// report the backup taken — see stageBackupTarball.
		if berr := stageBackupTarball(bkDir, bkPath, filepath.Base(stagingRootfs), filepath.Base(metaPath)); berr != nil {
			errMsg = berr.Error()
			// The sandbox is untouched and still running, so the next backup tick
			// simply re-captures it; the deferred cleanup reclaims the staging bytes.
			break
		}
		// Size of the archive we just proved readable, to compare against what the
		// PUT below claims it stored.
		bfi, _ := os.Stat(bkPath)

		s3Key := s3Client.Key("backups", p.SandboxID+".tar.zst")
		uploadStart := time.Now()
		uctx, ucancel, derr := offloadUploadContext(c, uploadStart)
		if derr != nil {
			errMsg = fmt.Sprintf("backup s3 upload: %v", derr)
			break
		}
		etag, n, uerr := s3Client.Upload(uctx, bkPath, s3Key)
		ucancel()
		uploadMs := time.Since(uploadStart).Milliseconds()
		if uerr != nil {
			errMsg = fmt.Sprintf("backup s3 upload: %v", uerr)
			break
		}
		// A short PUT that still returns 200 would leave object storage holding less
		// than what was verified, which lands us right back on discovering the
		// shortfall during a failover restore.
		if bfi != nil && n != bfi.Size() {
			errMsg = fmt.Sprintf("backup s3 upload: wrote %d bytes, local backup is %d", n, bfi.Size())
			break
		}
		log.Printf("[host-agent] sandbox %s backup uploaded (clone=%dms upload=%dms live total=%dms %d bytes → s3://%s/%s)",
			p.SandboxID, cloneMs, uploadMs, time.Since(t0).Milliseconds(), n, s3Client.Bucket(), s3Key)
		// Drop local staging — S3 is the master.
		_ = os.Remove(stagingRootfs)
		_ = os.Remove(metaPath)
		_ = os.Remove(bkPath)
		result = map[string]any{
			"ok":        true,
			"s3Bucket":  s3Client.Bucket(),
			"s3Key":     s3Key,
			"s3ETag":    etag,
			"sizeBytes": n,
			"cloneMs":   cloneMs,
			// The upload on its own, because tookMs minus cloneMs is not it —
			// tar+zstd sits between them. Sizing the upload budget and its
			// matching CP deadline (backupVisibilityTimeoutS) needed this number
			// and had to infer it from the other two.
			"uploadMs": uploadMs,
			"pausedMs": 0, // kept, and always 0: the VM is never paused for a backup now
			"tookMs":   time.Since(t0).Milliseconds(),
			// TRUE means the guest flush failed and this image is not
			// crash-consistent. Always present, never omitted: a field that only
			// appears on failure is one an operator cannot query for absence,
			// and "no row said false" would read as "every backup was clean".
			"noFlush": noFlush,
			// The freeze half of the same consistency point, on the same terms:
			// always present so absence is queryable. noFreeze TRUE means the
			// guest could not be frozen at all — an agent too old to know the
			// verb, or an error — and the image is only as consistent as the
			// instant it happened to be taken at. freezeExpired TRUE means the
			// freeze was taken but the clone outran its deadline and the guest
			// thawed itself part-way through, which is the same exposure. Either
			// one flags an image that may need an fsck repair on restore.
			"noFreeze":      !froze,
			"freezeExpired": freezeExpired,
			"freezeHeldMs":  freezeHeldMs,
		}

	case "sandbox.restore_from_backup":
		// Inverse of sandbox.backup. Filesystem-level restore: download the
		// tar from S3, extract rootfs.ext4 into the sandbox's jail dir,
		// then cold-boot via startVM (no CH snapshot restore — see the
		// comment in sandbox.backup for why we skip the memory image).
		// In-memory state is lost on purpose; everything on disk survives.
		var p struct {
			SandboxID  string `json:"sandboxId"`
			S3Key      string `json:"s3Key"`
			VsockCid   uint32 `json:"vsockCid"`
			Cpu        int    `json:"cpu"`
			RamMb      int    `json:"ramMb"`
			Gpus       int    `json:"gpus"`
			KernelPath string `json:"kernelPath"`
			// Cold boot via startVM → a brand-new TAP, usually on a DIFFERENT
			// host (this is the host-loss failover path), so there is no chain
			// anywhere to inherit. Replayed by the control plane.
			Egress *egresspolicy.Wire `json:"egress,omitempty"`
			// Volume mounts at head (backups never hold volume data).
			VolMounts json.RawMessage `json:"volMounts,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// Same third door as sandbox.restore above: this tears down and cold-boots
		// against the sandbox's own rootfs, so it must not run while the stop's
		// staging clone is still reading it. Not added to STAGE_FENCED_OPS — this op
		// falls through to the 1800s default, far above the 104s worst measured
		// clone, and adding it would SHORTEN that.
		unlockSnapshotLifecycle := lockSnapLifecycle(p.SandboxID)
		defer unlockSnapshotLifecycle()
		if rerr := recoverSnapshotRestoreTransaction(p.SandboxID, filepath.Join(dataRoot, "vms", p.SandboxID)); rerr != nil {
			errMsg = fmt.Sprintf("restore_from_backup: recover interrupted stop snapshot publication: %v", rerr)
			break
		}
		if s3Client == nil || p.S3Key == "" {
			errMsg = "restore_from_backup needs PT_S3_* configured AND a backup s3Key on the sandbox"
			break
		}
		// Gate the whole restore (S3 download + extract + boot) — this IS the
		// host-loss failover storm vector (N sandboxes restored onto one peer).
		acquireHeavyOp()
		defer releaseHeavyOp()
		bkDir := filepath.Join(dataRoot, "backups")
		_ = os.MkdirAll(bkDir, chPerVMPrivateDirPerm())
		bkPath := filepath.Join(bkDir, p.SandboxID+".tar.zst")
		t0 := time.Now()
		s3Ctx, s3Cancel := s3RestoreCtx(ctx)
		nb, derr := s3Client.Download(s3Ctx, p.S3Key, bkPath)
		s3Cancel()
		if derr != nil {
			errMsg = fmt.Sprintf("restore_from_backup s3 download: %v", derr)
			break
		}
		log.Printf("[host-agent] sandbox %s backup fetched from s3://%s/%s (%d bytes, %dms)",
			p.SandboxID, s3Client.Bucket(), p.S3Key, nb, time.Since(t0).Milliseconds())
		// Extract into a staging dir so we can validate before swapping into
		// the live jail. Tar contents: <id>.rootfs.ext4 + <id>.meta.json.
		stageDir, _ := os.MkdirTemp(bkDir, "restore-")
		// background=false: restore_from_backup is user-facing — the box does not
		// come back until this rootfs is staged. Near-full speed, not the idle
		// throttle that the 2026-10-13 idle-I/O change applied here (a co-resident
		// guest boot starves idle-class extracts: ~100s vs ~10s, 2026-10-14).
		out, err := exec.Command("nice", restoreTarArgs(bkPath, stageDir, false)...).CombinedOutput()
		if err != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = fmt.Sprintf("restore_from_backup tar: %v: %s", err, string(out))
			break
		}
		_ = os.Remove(bkPath)
		stagedRootfs := filepath.Join(stageDir, p.SandboxID+".rootfs.ext4")
		if _, err := os.Stat(stagedRootfs); err != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = fmt.Sprintf("restore_from_backup: rootfs missing in archive (%v)", err)
			break
		}

		// Pre-flight check: the kernel image must exist on THIS host. Templates
		// are host-local in v1 — a sandbox restored on a new host (e.g. via the
		// auto-failover reconciler step) hits this if the new host never built
		// the template. Better to fail loud here with a clear error than let
		// startVM die deep in CH with "kernel not found".
		if _, kerr := os.Stat(p.KernelPath); kerr != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = fmt.Sprintf("restore_from_backup: kernel %s missing on this host (template not built here); see research/operator-handbook.md §9", p.KernelPath)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
			break
		}

		// A RESTORED IMAGE IS UNTRUSTED INPUT. Tar readability and file
		// presence are not filesystem integrity, and until now that was the
		// whole admission test.
		//
		// PROD 2026-08-15: this path extracted and booted a backup carrying
		// ext4 metadata corruption. The guest logged 173 ext4 errors — first
		// in ext4_lookup on inode 393672 — and a directory entry left with
		// link count 0 made rename(2) return EUCLEAN inside the tenant's
		// runtime. The guest readiness probe passed the whole time, because
		// it asks the in-VM agent whether it is alive, not whether the
		// filesystem underneath it is sound.
		//
		// startVM DOES call e2fsck, but only inside `if diskGb > 0` (the disk
		// growth path), and restore passes diskGb=0 by design — so the check
		// that exists could never fire on the one input that is genuinely
		// foreign. Same shape as the layer-cache gate reading the wrong
		// filesystem: a guard that cannot run where it is needed.
		//
		// fsckExt4 REPAIRS in place and accepts exit 0/1/2, so a recoverable
		// image boots clean rather than being rejected; only uncorrected
		// corruption and operational failures (4/8/16, or e2fsck failing to
		// run at all) stop the restore. Check the STAGED file — startVM
		// reflink-clones from it, so repairing here is what the guest boots.
		//
		// Cleanup policy on rejection: the staged image is removed and the
		// e2fsck exit code plus bounded output travel in errorMessage. We do
		// not retain multi-gigabyte forensic copies here — unreaped rejects
		// would become a disk-pressure incident of their own; a quarantine
		// dir needs its own retention reaper before it is safe to add.
		fsck, ferr := fsckExt4(stagedRootfs)
		repaired, fsckOut := fsck.Repaired, fsck.Output
		if ferr != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = fmt.Sprintf("restore_from_backup: refusing to boot a damaged rootfs: %v", ferr)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
			break
		}
		// WHAT THE GATE FOUND HAS TO LEAVE THE HOST.
		//
		// Passing silently was how the ORIGINAL bug hid: 99 restores in 14 days
		// looked exactly like 99 validated ones. So the clean case logs, once,
		// and only to the journal — a guard that works is not an incident.
		//
		// A REPAIR is different and must page — but only a repair that a LIVE
		// CAPTURE DOES NOT EXPLAIN. The original form of this branch paged on
		// exit 1/2 alone, on the reasoning that the image came back from S3
		// byte-identical so any correction meant damage. The measurement behind
		// that (see fsckExt4) tested a quiesced filesystem and an fsfreeze that
		// prep_snapshot does not actually perform; it never tested the case
		// production runs. #596 stopped pausing the guest for a backup, so every
		// backup is now captured from a filesystem still allocating and freeing,
		// and ext4's lazily-maintained free-space counters come back stale in a
		// way journal replay cannot reconcile — they are not journalled.
		// e2fsck recomputes them and exits 1.
		//
		// The result on prod node-2-replacement was a gate that fired on 100% of
		// its input: 20 alerts in 7 days across 20 DISTINCT sandboxes, ZERO
		// clean, and every correction in the whole window was "Free blocks count
		// wrong" or "Free inodes count wrong". An alert with no true negatives
		// teaches its reader to ignore it, which is how the NEXT real one gets
		// missed — and the real one is 2026-08-15, whose signature (deleted
		// inodes, dangling directory entries, bitmap differences) lands in
		// Structural and still pages here.
		//
		// The boot proceeds either way, because a corrected image is bootable and
		// refusing would turn a recoverable restore into an outage.
		if repaired && len(fsck.Structural) > 0 {
			captureErr(fmt.Errorf("restore_from_backup: the restored rootfs was DAMAGED and e2fsck corrected it — "+
				"the sandbox boots, but this backup image was not sound and the backup pipeline that produced it "+
				"needs looking at. Corrections a live capture does not explain: %s | full: %s",
				strings.Join(fsck.Structural, " ~ "), fsckOut),
				"restore-fsck-repaired", map[string]string{"sandbox": p.SandboxID, "host": hostID})
		} else if repaired {
			// Expected for a backup of a busy sandbox. Journal-only: it is the
			// designed consequence of an unpaused backup, not an incident. It is
			// still LOGGED, because "the gate ran and corrected bookkeeping" and
			// "the gate did not run" must never look the same again.
			log.Printf("[restore] %s: rootfs fsck corrected only free-space counters (live-capture artefact, "+
				"no structural damage): %s", p.SandboxID, fsckOut)
		} else {
			log.Printf("[restore] %s: rootfs fsck clean", p.SandboxID)
		}

		// Hand the rootfs into the vmdir at the path startVM expects, then
		// cold-boot. startVM does its own reflink-clone of the template
		// rootfs by default; we replace that with our own backup rootfs by
		// pre-placing it where the cmd would have written. We pass the
		// staged file path AS the templateRootfsPath so startVM clones from
		// IT instead of the template's pristine image.
		// A copy still running here commits its volumes before it goes away.
		if len(volSandboxMounts(p.SandboxID)) > 0 {
			volFinalCommitAndClose(p.SandboxID, true, false)
		}
		stopVM(p.SandboxID) // safe even if not running
		volShareFromBoot(p.SandboxID, p.VolMounts)
		if verr := volPrepareBoot(ctx, p.SandboxID, volParseMounts(p.VolMounts)); verr != nil {
			_ = os.RemoveAll(stageDir)
			errMsg = fmt.Sprintf("restore_from_backup: %v", verr)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
			break
		}
		ip, err := startVM(p.SandboxID, p.Cpu, p.RamMb, p.Gpus, 0, p.KernelPath, stagedRootfs, p.VsockCid, p.Egress)
		if err != nil {
			volAbortBoot(p.SandboxID)
			_ = os.RemoveAll(stageDir)
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if !waitForGuestReady(p.SandboxID, 30*time.Second+gpuReadyTimeout(p.Gpus, p.RamMb)-guestReadyTimeout()) {
			_ = os.RemoveAll(stageDir)
			errMsg = "restore_from_backup: in-VM agent didn't respond within 30s"
			volAbortBoot(p.SandboxID)
			stopVM(p.SandboxID) // don't leak the DOA VM (see sandbox.create)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg, "internalIp": ip}
		} else if refused := volAfterBoot(ctx, p.SandboxID, volBootFailStart); refused != nil && refused.mountFailed {
			_ = os.RemoveAll(stageDir)
			stopVM(p.SandboxID)
			refused.closeDisks()
			errMsg = "restore_from_backup: " + refused.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg, "internalIp": ip}
		} else {
			_ = os.RemoveAll(stageDir)
			// Same as sandbox.restore: a copy that ran here committed after the
			// control plane read the head these devices opened at.
			go volPullToHead(p.SandboxID, volParseMounts(p.VolMounts))
			go startGuestNetKeepalive(p.SandboxID) // a cold boot, as in sandbox.create
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
			result = map[string]any{"ok": true, "ip": ip, "took_ms": time.Since(t0).Milliseconds()}
		}

	case "sandbox.transfer":
		// Copy /var/platinum/data/vms/<id>/ to a given target path (used for cross-host
		// migration). Source host-agent does the copy because it runs as root and
		// has read access to /var/platinum/data/.
		var p struct {
			SandboxID  string `json:"sandboxId"`
			TargetPath string `json:"targetPath"`
			TargetHost string `json:"targetHost"` // optional: ssh+rsync if non-empty
		}
		_ = json.Unmarshal(c.Payload, &p)
		unlockSnapshotLifecycle := lockSnapLifecycle(p.SandboxID)
		defer unlockSnapshotLifecycle()
		src := filepath.Join(dataRoot, "vms", p.SandboxID)
		// Same preparation as sandbox.archive: the target must receive a
		// converged pair, not a journal mid-rename or orphaned candidates.
		transferExcludes, prepErr := prepareJailForCopy(p.SandboxID, src)
		if prepErr != nil {
			errMsg = fmt.Sprintf("transfer: %v", prepErr)
			break
		}
		// cp -a and rsync -a keep uid numbers: a per-VM CH uid (ch_pervm_uid.go)
		// this host no longer runs is root's again before the copy.
		chUIDNormalizeTree(src)
		var out []byte
		var err error
		if p.TargetHost == "" || p.TargetHost == publicIP {
			// Same physical box: cp -a --reflink
			if err := os.MkdirAll(p.TargetPath, 0755); err != nil {
				errMsg = err.Error()
				break
			}
			// Background: a migration copy has no user in front of it, and it is
			// a whole-VM-directory reflink — by far the largest single thing that
			// takes a slot. Ungated before 2026-08-14.
			out, _, _, err = runReflink("transfer "+p.SandboxID, true, "cp", "-a", "--reflink=auto", src, p.TargetPath)
		} else if serr := hostSSHUsable(p.TargetHost); serr != nil {
			// Cross-host rsync needs host→host ssh, and host-agent runs as ROOT,
			// so it connects as root@<target> with the fleet migration key
			// (rsync-only forced command on the peer — see hostSSHUsable).
			// Left unprobed, a fleet without that key turned the 2026-07-21 S3
			// incident into 684 identical "Permission denied (publickey)"
			// failures that buried the real cause (archive uploads blowing
			// their deadline) under an error about ssh keys. Probe, then fail
			// with the truth.
			errMsg = fmt.Sprintf("transfer: cross-host rsync unavailable on this fleet (%v). "+
				"The supported cross-host path is S3 CAS (sandbox.fetch_snap); this rsync fallback only works "+
				"where host→host ssh is permitted. If you are seeing this, the S3 step failed FIRST — "+
				"check that host's s3Configured + the preceding s3.upload/fetch error, not ssh keys.", serr)
		} else {
			// Remote: rsync over ssh. NO trailing slash on src — without that
			// fix the SBX dir name strips and contents scatter into the parent
			// /vms/. With src bare, rsync recreates /vms/SBX/ remotely (matching
			// the same-box cp -a path).
			dst := fmt.Sprintf("%s:%s/", p.TargetHost, p.TargetPath)
			out, err = exec.Command("rsync", transferRsyncArgs(src, dst, p.SandboxID, transferExcludes)...).CombinedOutput()
		}
		if err != nil {
			errMsg = fmt.Sprintf("transfer: %v: %s", err, string(out))
		} else {
			result = map[string]any{"ok": true}
		}

	case "sandbox.push_snap":
		var p struct {
			SandboxID    string `json:"sandboxId"`
			CaptureToken string `json:"captureToken"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		pushed, reason, err := repushStopSnap(p.SandboxID, p.CaptureToken)
		if err != nil {
			errMsg = err.Error()
		} else {
			if pushed {
				log.Printf("[host-agent] push_snap %s: memory image re-push handed to the background path (token %s)", p.SandboxID, p.CaptureToken)
			} else {
				log.Printf("[host-agent] push_snap %s: nothing to push — %s", p.SandboxID, reason)
			}
			result = map[string]any{"ok": true, "pushed": pushed, "reason": reason}
		}
	case "sandbox.delete_dir":
		// Remove a sandbox's jail dir on this host. Used for cleanup after migration.
		var p struct {
			SandboxID            string `json:"sandboxId"`
			NotAfterMs           int64  `json:"notAfterMs"`
			ExpectedCaptureToken string `json:"expectedCaptureToken"`
		}
		// os.RemoveAll below takes <dataRoot>/vms/<id>: an empty id is every
		// sandbox on the host and ".." the data root. Same gate as sandbox.delete.
		if json.Unmarshal(c.Payload, &p) != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil ||
			(c.SandboxID != nil && *c.SandboxID != p.SandboxID) {
			errMsg = "sandbox.delete_dir invalid target identity"
			break
		}
		dir := filepath.Join(dataRoot, "vms", p.SandboxID)
		unlockSnapshotLifecycle := lockSnapLifecycle(p.SandboxID)
		defer unlockSnapshotLifecycle()
		// FMEA G3/C4: host_commands are at-least-once. A redelivered delete_dir
		// must NOT wipe a dir the sandbox round-tripped back to (A→B→A) and
		// re-materialized. If the rootfs was (re)written AFTER the migration
		// scheduled this cleanup, the dir is the fresh copy — skip the delete.
		// A command in flight on this sandbox here (for instance a sandbox.start
		// in its post-resume steps, which run after the lifecycle lock is
		// released) means the dir is not a migration leftover right now. Skip;
		// the heartbeat disk reaper still collects a dir that really is one.
		if sandboxBusyElsewhere(p.SandboxID) {
			log.Printf("[host-agent] delete_dir %s SKIPPED: sandbox-busy", p.SandboxID)
			result = map[string]any{"ok": true, "skipped": "sandbox-busy"}
			break
		}
		if allowed, reason := migratedSandboxDirCleanupAllowed(p.SandboxID, dir, p.NotAfterMs, p.ExpectedCaptureToken); !allowed {
			log.Printf("[host-agent] delete_dir %s SKIPPED: %s", p.SandboxID, reason)
			result = map[string]any{"ok": true, "skipped": reason}
			break
		}
		_ = os.RemoveAll(dir)
		releaseStoppedIPHold(p.SandboxID) // the box lives on another host now
		result = map[string]any{"ok": true}

	case "sandbox.fetch_snap":
		// Cross-host fast resume: target host pulls rootfs + stop-snap from
		// S3 via CAS (chunks hit the per-host /var/platinum/data/cas-chunks
		// cache wherever they already exist) instead of rsync-from-source.
		// Comparable to E2B's per-node NFS-cache wrapper + BuildBuddy's
		// SHA-keyed chunk reuse — primitives #1 + #2 from competitor
		// research (see git log).
		//
		// On any failure the cmd is marked failed and the CP-side migration
		// path falls back to its existing rsync-over-ssh transfer. Never
		// destroys local-disk state of a sandbox already on this host.
		var p struct {
			SandboxID string   `json:"sandboxId"`
			Refs      SnapRefs `json:"refs"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.SandboxID == "" {
			errMsg = "fetch_snap: missing sandboxId"
			break
		}
		if !p.Refs.HasMemory() && !p.Refs.HasRootfs() {
			errMsg = "fetch_snap: refs empty (no rootfs/memory pointer)"
			break
		}
		jailDir := filepath.Join(dataRoot, "vms", p.SandboxID)
		t0 := time.Now()
		fctx, fcancel := context.WithTimeout(chunkclass.With(context.Background(), chunkclass.Labels{Cause: chunkclass.CauseFetch}), 30*time.Minute)
		ferr := downloadVMDirFromS3(fctx, p.SandboxID, jailDir, p.Refs)
		fcancel()
		if ferr != nil {
			errMsg = fmt.Sprintf("fetch_snap: %v", ferr)
			break
		}
		// The fetched stop-meta carries the box's guest IP: register the claim,
		// as unarchive does, or the sandbox.start that follows is refused over an
		// address only stopped boxes hold (see precheckArrivingResumeIP).
		if !reserveStoppedIPFromJail(p.SandboxID, jailDir) {
			log.Printf("[host-agent] sandbox %s fetched without an IP hold (no memory stop-meta, or its address is live here)", p.SandboxID)
		}
		result = map[string]any{
			"ok":          true,
			"took_ms":     time.Since(t0).Milliseconds(),
			"rootfsBytes": p.Refs.RootfsSizeBytes,
			"memBytes":    p.Refs.MemSizeBytes,
		}

	case "snapshot.delete":
		// Remove an on-disk snapshot dir. Without this, snapshot DB rows could
		// be deleted but the ~256MB+ snapshot blobs leaked on host disk forever.
		var p struct {
			SandboxID  string `json:"sandboxId"`
			SnapshotID string `json:"snapshotId"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// validateIdentifier, not a slash check: ".." passed that one and would
		// have removed dataRoot itself (snapshots/../..).
		if err := validateIdentifier("sandboxId", p.SandboxID); err != nil {
			errMsg = "invalid sandboxId/snapshotId: " + err.Error()
		} else if err := validateIdentifier("snapshotId", p.SnapshotID); err != nil {
			errMsg = "invalid sandboxId/snapshotId: " + err.Error()
		} else {
			snapPath := filepath.Join(dataRoot, "snapshots", p.SandboxID, p.SnapshotID)
			// Its warm capture is cancelled and waited out first: a builder still
			// writing warm.partial/ would leave the dir half-removed (snapshot_warm.go).
			warmDone := quiesceWarm(snapPath)
			_ = os.RemoveAll(snapPath)
			warmDone()
			result = map[string]any{"ok": true, "removed": snapPath}
		}

	case "sandbox.egress_policy":
		// Apply a per-sandbox network policy: nftables rules on the sandbox's
		// TAP, plus — when the policy needs a hostname to decide, or carries a
		// request transform — a redirect of :80/:443 into the egress proxy.
		//
		// The payload carries BOTH the v2 shape and the original {mode, cidrs}
		// approximation. Which one is honoured is decided by `v` in
		// internal/egresspolicy: a v1 payload never yields a proxy, so an old
		// control plane cannot arm one by accident.
		var p struct {
			SandboxID string `json:"sandboxId"`
			egresspolicy.Wire
		}
		_ = json.Unmarshal(c.Payload, &p)
		if err := applyEgressPolicy(p.SandboxID, p.Wire); err != nil {
			errMsg = err.Error()
		} else {
			// Echo the version actually enforced. The control plane compares it
			// against what it sent, so a sandbox landing on a host-agent that
			// predates domain filtering is reported to the caller instead of
			// silently enforcing less than they asked for.
			result = map[string]any{
				"ok": true, "v": 2,
				"mode": p.Mode, "cidrs": p.CIDRs,
				"domains": len(p.Domains), "rules": len(p.Rules), "proxy": p.Proxy,
			}
		}

	case "sandbox.egress_blocked":
		// Read-only: this sandbox's blocked-connection log (egressblocked.go).
		var p struct {
			SandboxID string `json:"sandboxId"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if r, err := blockedReport(p.SandboxID); err != nil {
			errMsg = err.Error()
		} else {
			result = r
		}

	case "sandbox.grow_disk":
		var p struct {
			SandboxID string `json:"sandboxId"`
			DiskGb    int    `json:"diskGb"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if r, err := growSandboxDisk(p.SandboxID, p.DiskGb); err != nil { // disk_grow.go
			errMsg = err.Error()
		} else {
			result = r
		}

	case "sandbox.resize_live":
		// Live CPU/RAM resize of a running VM (live_resize.go). The control
		// plane reserved the delta before sending this and settles from the
		// result (apps/api/src/liveResize.ts).
		var p struct {
			SandboxID string `json:"sandboxId"`
			CPU       int    `json:"cpu"`
			RamMb     int    `json:"ramMb"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if r, err := resizeSandboxLive(p.SandboxID, p.CPU, p.RamMb); err != nil {
			errMsg = err.Error()
		} else {
			result = r
		}

	case "sandbox.stop":
		var p struct {
			SandboxID string `json:"sandboxId"`
			Runtime   string `json:"runtime,omitempty"`
			// GuestHung: the control plane says the guest is not answering (a heal
			// or a restart of such a box). The stop then never waits on the guest
			// (guest_liveness.go).
			GuestHung bool `json:"guestHung,omitempty"`
			// DiscardMemory: the caller asked for a stop without memory
			// (stop_discard_memory.go). The next start cold-boots the kept disk.
			DiscardMemory bool `json:"discardMemory,omitempty"`
			// KeepForkMemory: a warm fork stops with a memory image too
			// (stop_discard_memory.go). An older control plane never sends it.
			KeepForkMemory bool `json:"keepForkMemory,omitempty"`
			// HotPauseSec: a granted org's /pause (hot_pause.go). The VM is
			// paused in place for this many seconds (at most 60) and stopped
			// as below when they end. An older control plane never sends it.
			HotPauseSec int `json:"hotPauseSec,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		noteStopRuntime(p.SandboxID, p.Runtime)
		// HOT PAUSE: before every hint below and before zeroize, because nothing
		// is saved or torn down now. A refusal (no window, a GPU, a volume, a
		// cell, memory pressure...) stops as before.
		if w := hotPauseWindow(p.HotPauseSec); w > 0 && !p.GuestHung && !p.DiscardMemory {
			herr := hotPauseVM(p.SandboxID, c.ID, w, p.KeepForkMemory, hotPauseRefusal)
			if herr == nil {
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "stopped", "snapCaptureToken": c.ID}
				result = hotPauseCompletionResult(w)
				break
			}
			log.Printf("[hot-pause] %s: %v; stopping as before", p.SandboxID, herr)
		}
		noteStopGuestHung(p.SandboxID, p.GuestHung)
		noteStopDiscardMemory(p.SandboxID, p.DiscardMemory)
		noteStopKeepForkMemory(p.SandboxID, p.KeepForkMemory && !p.DiscardMemory)
		// Zeroize BEFORE the stop, not after. pauseAndSave writes a memory
		// snapshot; a credential still armed at that point is a credential the
		// host is holding while the bytes that reference it are being persisted,
		// and a failed stop that leaves the box running just gets its lease back
		// on the next reconcile tick (≤15 s) — the fail-closed direction.
		zeroizeSandbox(p.SandboxID, "sandbox.stop")
		stop := func() error { return pauseAndSave(p.SandboxID, c.ID) }
		rootVol := volHasRootMount(p.SandboxID)
		if rootVol {
			stop = func() error { return stopRootVolume(p.SandboxID) }
		}
		stopErr := stop()
		// The hints were for this stop only, whichever path it took.
		noteStopGuestHung(p.SandboxID, false)
		noteStopDiscardMemory(p.SandboxID, false)
		noteStopKeepForkMemory(p.SandboxID, false)
		if err := stopErr; err != nil {
			if errors.Is(err, errAlreadyStopped) {
				// Already stopped / deleted / never on this host → idempotent no-op
				// success. Report 'stopped' (the desired end state) and DON'T fail the
				// command: a stop on a not-running box (duplicate delivery, reconciler
				// auto-stop of a drifted deleted-but-'stopped' row) must not spam
				// cmd_failed + 'not running on this host' host_events.
				log.Printf("[host-agent] sandbox.stop %s: not running here — no-op (already stopped)", p.SandboxID)
				releaseCellS3Identity(p.SandboxID)
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "stopped"}
			} else if errors.Is(err, errStopSuperseded) {
				// A newer boot owns this id.  Finalize the stale command without a
				// state payload: stopped would clobber the new run, while failed /
				// running would resurrect an old one.  The current lifecycle command
				// alone owns convergence.
				log.Printf("[host-agent] sandbox.stop %s: stale command superseded by newer boot — no-op", p.SandboxID)
			} else {
				errMsg = err.Error()
				stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "errorMessage": errMsg}
			}
		} else {
			// A stop RELEASES THE GUEST ADDRESS back into the allocator (see
			// pause_ipreclaim_test.go), so the identity's source binding now names
			// an address allocIP can hand to a different sandbox in a different
			// org. releaseCellS3Identity's own rule applies: "guest addresses are
			// recycled, so anything keyed to one has to die with it." Without this
			// a leaked credential keeps working — from whoever inherits the
			// address, which is exactly the containment the binding exists for.
			//
			// AFTER the stop succeeds, not before, and this is the opposite call
			// from zeroizeSandbox above. Zeroize fails closed early because a
			// still-running box gets its lease back on the next reconcile tick.
			// This has no such backstop: prepareCellStorage re-mints on
			// sandbox.start and nowhere else, so releasing before a stop that then
			// FAILED would leave a running cell with no storage identity at all.
			releaseCellS3Identity(p.SandboxID)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "stopped", "snapCaptureToken": c.ID}
			if rootVol {
				// No memory image: nothing for a capture token to name.
				delete(stateUpdate, "snapCaptureToken")
			}
			// Whether this stop saved memory or downgraded to disk-only, so the
			// stop's own answer says it rather than the next start (stop_memory.go).
			// And how it stopped: stopPath, and saved (crash_consistent when the
			// guest did not answer and CH was killed before the commit).
			if r := withStopOutcome(stopCompletionResult(p.SandboxID, rootVol), takeStopOutcome(p.SandboxID)); r != nil {
				result = r
			}
		}

	case "sandbox.start":
		var p struct {
			SandboxID string    `json:"sandboxId"`
			SnapRefs  *SnapRefs `json:"snapRefs,omitempty"`
			// Which backend, and whose storage prefix. Present for the same
			// reason sandbox.create carries them, and load-bearing on exactly
			// the path the comment below already names: a host that never held
			// this sandbox has no identity for it and no marker to recover one
			// from. Absent on an older CP, which reads as "not a cell".
			Runtime string `json:"runtime,omitempty"`
			OrgID   string `json:"orgId,omitempty"`
			// The Worker this cell serves: its folder under the org prefix.
			// Absent (older CP, or a cell created without one) means the org root.
			Worker string `json:"worker,omitempty"`
			// The sandbox's stored policy, replayed by the control plane.
			// teardownTAP deleted the nft chain when it stopped, so a start
			// with no policy in the payload means a locked-down sandbox comes
			// back wide open. loadAndResume applies it to the new TAP before CH
			// runs.
			Egress *egresspolicy.Wire `json:"egress,omitempty"`
			// The sandbox's own env, replayed by the control plane. A resume is a
			// COLD BOOT: the guest's environment comes from the kernel cmdline this
			// agent writes, and pendingEnvVars is in-memory and filled by
			// sandbox.create. Without this a stopped sandbox comes back with none
			// of what the caller set. Absent on an older CP, which reads as the
			// pre-fix behaviour.
			EnvVars map[string]string `json:"envVars,omitempty"`
			// The sandbox's shape, so a jail with a kept rootfs and no
			// stop-meta can still cold-boot (recoverMissingStopMeta). Absent on
			// an older CP, which keeps the old hard failure. gpus is absent for
			// a sandbox without any, too.
			Cpu      int    `json:"cpu,omitempty"`
			RamMb    int    `json:"ramMb,omitempty"`
			Gpus     int    `json:"gpus,omitempty"`
			VsockCid uint32 `json:"vsockCid,omitempty"`
			// Volume mounts at head, for a start that cold-boots. A memory
			// resume reopens the mounts its vol-meta.json names instead.
			VolMounts json.RawMessage `json:"volMounts,omitempty"`
			// The control plane applies the mounted reports this completion
			// carries (vol_carry.go), for a memory resume and a cold one alike.
			VolReportsInDone bool `json:"volReportsInDone,omitempty"`
			// The guest address the control plane has on record for this box
			// (sandboxes.internal_ip). A memory image carries that address and
			// cannot be re-addressed, so it is also what reclaimGuestIP will
			// demand. Used only to refuse early when the stop-snap is not on
			// this host yet; the local stop-meta wins when it is. Absent on an
			// older CP, which keeps the late refusal.
			IP string `json:"ip,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// A hot-paused VM (hot_pause.go) runs again where it is: no restore, no
		// fresh TAP. The policy this start replays goes onto the TAP it kept
		// before the guest runs. A VM that is not hot-paused here (any more)
		// starts as below.
		ip, ok, herr := hotResume(p.SandboxID, hotStartEgress(p.SandboxID, p.Egress))
		if herr != nil {
			// The VM is paused in place again with its memory (its stop rolled
			// back): the start fails and the box stays stopped and hot-paused.
			errMsg = herr.Error()
			result = map[string]any{"hotPauseKept": true}
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "stopped", "errorMessage": errMsg}
			break
		}
		if ok {
			result = map[string]any{"restore": "memory", "ramRestored": true, "hotPause": true}
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
			break
		}
		if p.VolReportsInDone {
			volCarryTake = volCarryReports(p.SandboxID)
		}
		volShareFromBoot(p.SandboxID, p.VolMounts)
		volStashStart(p.SandboxID, volParseMounts(p.VolMounts))
		defer volTakeStart(p.SandboxID)
		// Cell storage on the RESUME path, and it matters most when this host has
		// never seen the sandbox before — the cross-host case the comment below
		// already handles for the disk bytes but not for the credential.
		//
		// Credentials are derived per HOST, so the one baked into a stop-snap
		// belongs to the host that took it. Resumed anywhere else it resolves to
		// nothing and the gateway answers 403 to every storage request, for the
		// life of the sandbox. Staging the managed env here means a cold-boot
		// resume (which re-clones the overlay and rewrites /etc/pt-env) comes up
		// with this host's credential instead.
		//
		// A MEMORY-snapshot resume cannot be helped this way — the process is
		// already running with the old environment — so a cell that must move
		// hosts should be recreated rather than migrated. infra/celld/RUNBOOK.md
		// says so.
		//
		// The caller's env FIRST and the managed storage settings ON TOP — the
		// same order sandbox.create uses, and for the same reason: the runner
		// reads its configuration from the environment, so a caller-set AWS_* or
		// CELLD_ENDPOINT must not displace the gateway that scopes it to its
		// org's prefix. This used to ASSIGN `managed`, which threw the caller's
		// own env away on every resume.
		startEnv := p.EnvVars
		if cellRuntimeManagesStorage(p.Runtime) {
			if managed, err := prepareCellStorage(p.SandboxID, p.OrgID, p.Worker); err != nil {
				errMsg = fmt.Sprintf("sandbox.start: cell storage unavailable: %v", err)
				break
			} else {
				if startEnv == nil {
					startEnv = map[string]string{}
				} else {
					startEnv = cloneStringMap(startEnv)
				}
				for k, v := range managed {
					startEnv[k] = v
				}
			}
		}
		if startEnv != nil {
			envVarsMu.Lock()
			pendingEnvVars[p.SandboxID] = startEnv
			envVarsMu.Unlock()
		}
		// If the local stop-snap is missing (host crash, manual cleanup,
		// or cross-host resume to a host that never held the sandbox),
		// fetch the bytes from S3 first using the snap_refs the CP
		// carried over. Same path the cross-host migration uses; just
		// triggered from /resume instead of /migrate. No-op when the
		// local files are already present.
		jailDir := filepath.Join(dataRoot, "vms", p.SandboxID)
		fetchedWarm := &fetchedFullWarm{}
		defer fetchedWarm.join()
		fetchAuthoritative := func() (fetchErr error) {
			defer func() {
				if fetchErr != nil {
					fetchedWarm.join()
				}
			}()
			// Refuse a start the address already rules out BEFORE the fetch. Prod
			// 2026-10: ~8% of all starts ended in "guest IP ... already reserved
			// on this host", and for a box whose snapshot lives in S3 the refusal
			// came only after the whole snapshot was fetched (37 s measured for
			// one, up to ~53 s). The verdict is one map lookup.
			if perr := startResumeIPPrecheck(p.SandboxID, p.IP, p.SnapRefs); perr != nil {
				return perr
			}
			log.Printf("[host-agent] sandbox %s: local stop-snap is missing or from another capture; fetching authoritative S3 snap_refs", p.SandboxID)
			fctx, fcancel := context.WithTimeout(chunkclass.With(context.Background(), chunkclass.Labels{Cause: chunkclass.CauseResume}), 30*time.Minute)
			defer fcancel()
			fctx = withFetchedFullWarm(fctx, fetchedWarm)
			if err := downloadVMDirFromS3WithLifecycle(fctx, p.SandboxID, jailDir, *p.SnapRefs, true, true, false); err != nil {
				return err
			}
			// Same as sandbox.fetch_snap: the fetched image's address is this box's claim.
			reserveStoppedIPFromJail(p.SandboxID, jailDir)
			return nil
		}
		recoveredStopMeta := false
		// The control plane's deadline for this start: if the fence below is held
		// past it (a long transfer or stop of the same box), the start is refused
		// as expired instead of resuming a box the CP already failed (start_deadline.go).
		startDeadline, _ := cmdExecDeadline(c)
		if !startDeadline.IsZero() {
			resumeDeadlines.Store(p.SandboxID, startDeadline)
			defer resumeDeadlines.Delete(p.SandboxID)
		}
		startLifecycle, err := runSnapshotStartLifecycleBy(startDeadline, p.SandboxID, jailDir, p.SnapRefs, fetchAuthoritative, func() (string, error) {
			// After the source decision, so an authoritative fetch always wins
			// over booting whatever disk was left behind.
			// Join on every return before the lifecycle wrapper unlocks on error.
			defer fetchedWarm.join()
			recovered, rerr := recoverMissingStopMeta(p.SandboxID, jailDir, p.Cpu, p.RamMb, p.Gpus, p.VsockCid)
			if rerr != nil {
				return "", fmt.Errorf("recover missing stop-meta: %w", rerr)
			}
			if gerr := reconcileStopMetaGPUs(p.SandboxID, jailDir, p.Gpus); gerr != nil {
				return "", gerr
			}
			recoveredStopMeta = recovered
			return loadAndResumeLocked(p.SandboxID, p.Egress, fetchedWarm)
		})
		if err == nil && recoveredStopMeta {
			if perr := postGuestStateEvent(p.SandboxID, "kept-disk-cold-booted", ""); perr != nil {
				log.Printf("[host-agent] sandbox %s: could not report the recovered stop-meta: %v", p.SandboxID, perr)
			}
		}
		// Safety net only: both success branches release the lock themselves as
		// soon as the guest is restored, and releaseLifecycle is idempotent.
		defer startLifecycle.releaseLifecycle()
		if err != nil {
			errMsg = err.Error()
			// A failed fetch never reaches the live stop-snap directory (it is
			// staged and validated first), so the control plane may replay it.
			// Older agents omit this and keep their one-shot failure.
			result = map[string]any{"snapshotRestoreStaged": true}
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else if startLifecycle.AlreadyRunning {
			startLifecycle.releaseLifecycle()
			result = snapshotStartCompletionResult(startLifecycle)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": startLifecycle.IP}
		} else {
			// CH has restored from the published files: the lock's guarantee
			// (no cleanup between source selection and CH readiness) is met.
			// Release it now rather than at handler exit, so the next stop's
			// staging clone, a delete and eviction do not wait out the CA sync
			// below. That step stays protected without it: this command is
			// still in flight, and sandbox.delete, stop-snap eviction and
			// migration cleanup all refuse a sandbox with a command in flight
			// (sandboxBusy / sandboxBusyElsewhere).
			startLifecycle.releaseLifecycle()
			ip := startLifecycle.IP
			// A restored guest carries the trust store from the snapshot it was
			// taken with; re-import so a rotated authority still verifies.
			syncGuestCA(p.SandboxID)
			result = snapshotStartCompletionResult(startLifecycle)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		}

	case "sandbox.resize_boot":
		// In-place resize: cold-boot an EXISTING (stopped) sandbox at a new
		// cpu/ram/disk. Unlike sandbox.start (which --restores the stop-snap and
		// is therefore frozen at the old vCPU/RAM topology), this boots a fresh CH
		// from the per-sandbox overlay — the user's DISK is preserved, in-memory
		// state is not (resize = restart). startVM skips the
		// reflink clone because rootfsPath == the overlay. The stale stop-snap
		// (old topology) is discarded so a later /stop re-snaps cleanly.
		var p struct {
			SandboxID  string `json:"sandboxId"`
			CPU        int    `json:"cpu"`
			RamMb      int    `json:"ramMb"`
			DiskGb     int    `json:"diskGb"`
			Gpus       int    `json:"gpus"`
			VsockCid   uint32 `json:"vsockCid"`
			KernelPath string `json:"kernelPath"`
			// A resize is a cold RESTART: startVM builds a new TAP, so the nft
			// chain the sandbox had before its /stop is long gone. Replayed by
			// the control plane like every other fresh-TAP op.
			Egress *egresspolicy.Wire `json:"egress,omitempty"`
			// Volume mounts at head: a resize is a cold boot like any other.
			VolMounts json.RawMessage `json:"volMounts,omitempty"`
			// Burst vCPUs (CP sandboxBurstColdPayload, cpu_burst.go): a resize's
			// restart boots them as the create did. Absent = cpu vCPUs.
			CpuMax int `json:"cpuMax,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		noteBurstAsk(p.SandboxID, p.CpuMax)
		defer noteBurstAsk(p.SandboxID, 0)
		// THE SECOND DOOR into the stop-snap tear. loadAndResume fences against
		// the staging clone because a /start makes the guest run again; a RESIZE
		// does exactly the same thing, and worse — resize2fs REWRITES the rootfs.
		//
		// The sequence, which the fence on /start alone does not close: a stop's
		// clone is queued behind cloneGate, the stop blows its visibility
		// deadline, the reconciler settles the row to 'stopped', and the user
		// resizes instead of starting. resize2fs rewrites the rootfs while the
		// clone is still queued; cp then clones the rewritten disk against the
		// pause-time memory image, HasRootfs && HasMemory are both true, and
		// postSnapRefs publishes the pairing. Nothing clears snap_refs on a
		// resize — only stopDiskOnly calls postSnapRefsCleared — so that torn
		// manifest is what a cross-host resume gets, days later, silently.
		//
		// Same barrier as loadAndResume: wait for the clone (seconds), never for
		// the upload (up to 30 minutes).
		unlockSnapshotLifecycle := lockSnapLifecycle(p.SandboxID)
		defer unlockSnapshotLifecycle()
		jailDir := filepath.Join(dataRoot, "vms", p.SandboxID)
		if rerr := recoverSnapshotRestoreTransaction(p.SandboxID, jailDir); rerr != nil {
			errMsg = fmt.Sprintf("resize_boot: recover interrupted stop snapshot publication: %v", rerr)
			break
		}
		overlay := filepath.Join(jailDir, "rootfs.ext4")
		if _, statErr := os.Stat(overlay); statErr != nil {
			errMsg = fmt.Sprintf("resize_boot: per-sandbox rootfs %s missing on this host", overlay)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
			break
		}
		volShareFromBoot(p.SandboxID, p.VolMounts)
		resizeMounts := volParseMounts(p.VolMounts)
		if verr := volPrepareBoot(ctx, p.SandboxID, resizeMounts); verr != nil {
			errMsg = fmt.Sprintf("resize_boot: %v", verr)
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
			break
		}
		ipR, errR := startVM(p.SandboxID, p.CPU, p.RamMb, p.Gpus, p.DiskGb, p.KernelPath, overlay, p.VsockCid, p.Egress)
		if errR != nil {
			volAbortBoot(p.SandboxID)
			// Boot failed: KEEP the stop-snap so the sandbox can still recover via a
			// resume — deleting it up-front would make a failed resize strictly worse
			// than a failed start (no snapshot left to fall back to).
			errMsg = errR.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else {
			// Booted fresh at the new topology — NOW discard the stale stop-snap (old
			// cpu/ram) so a later host-loss→stopped→start can't --restore an
			// incompatible snapshot. The next /stop writes a fresh one.
			_ = os.RemoveAll(filepath.Join(jailDir, "stop-snap"))
			releaseStoppedIPHold(p.SandboxID) // the stop-meta that named the old address is gone
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ipR}
			// This op reports running without waiting for the guest; the guest
			// mounts, and the keepalive of a cold boot (as in sandbox.create),
			// follow once its agent answers.
			go func(id string, mounts bool) {
				defer guard("volResizeMounts")
				if waitForGuestReady(id, gpuReadyTimeout(p.Gpus, p.RamMb)) {
					go startGuestNetKeepalive(id)
					if mounts {
						volAfterBoot(context.Background(), id, volBootGoesOn)
					}
				}
			}(p.SandboxID, len(resizeMounts) > 0)
		}

	case "sandbox.warm_chunks":
		// Phase 2 of the H2H replica architecture: the CP enqueues this
		// to each family peer of the source host after a sandbox's
		// stop-snap finishes uploading to S3. The peer downloads the
		// SAME bytes the source has (rootfs.ext4 + stop-snap/memory-ranges
		// + sidecar JSONs) and writes them into its jail dir, so when a
		// subsequent /resume targets this peer, downloadVMDirFromS3 sees
		// the files already exist at the right size + etag and short-
		// circuits to a no-op. The /resume timeline then drops to "CH
		// UFFD restore" (~150 ms host-side) instead of "S3 fetch + disk
		// write" (165 s for kortix-8 GB cross-host, observed 2026-05-28).
		//
		// The earlier "chunks-only" variant of this op (kept chunks in
		// /var/platinum/data/cas-chunks but didn't assemble files) won the
		// network budget but left the 24 GiB disk write on /resume's
		// critical path — net zero on wall-clock. FAA: if it doesn't
		// move the user-visible latency, it's not done. Doing the
		// disk write here, BEFORE the user's /resume, is the right
		// trade: warm_chunks runs async after /stop, the user has
		// already left, and the work is amortised across the warming
		// window. Peer disk cost: one full snap per warmed sandbox
		// (24 GiB for kortix). At fleet scale we'll add LRU eviction
		// by snap_refs_uploaded_at age; for now the operator's manual
		// cleanup of /var/platinum/data/vms is the safety valve.
		//
		// Failure model: best-effort. A failed materialize means /resume
		// falls back to the existing fetch_snap path on the same peer
		// (which re-runs the same materialize). No correctness risk.
		p := parseWarmChunksPayload(c.Payload)
		if casMat == nil {
			errMsg = "s3/cas not configured on this host"
			break
		}
		if p.Refs.RootfsManifestKey == "" && p.Refs.MemManifestKey == "" {
			errMsg = "warm_chunks: empty manifest refs"
			break
		}
		refs := p.snapRefs()
		jailDir := filepath.Join(dataRoot, "vms", p.SandboxID)
		// Generous timeout — 24 GiB cold fetch at our prior measured
		// throughput is ~3-4 min, plus disk-write tail. The host_commands
		// row's per-op visibility timeout cuts in around the same scale
		// (1800 s default for background ops), so cap our context just
		// under that.
		wctx, wcancel := context.WithTimeout(chunkclass.With(context.Background(), chunkclass.Labels{Cause: chunkclass.CausePrewarm}), 25*time.Minute)
		ferr := downloadVMDirFromS3Background(wctx, p.SandboxID, jailDir, refs)
		wcancel()
		if ferr != nil {
			errMsg = ferr.Error()
			break
		}
		if rerr := postReplicaArrived(p.SandboxID, p.SnapVersion); rerr != nil {
			log.Printf("[host-agent] sandbox %s: warm done but replica-arrived POST failed: %v", p.SandboxID, rerr)
		}
		result = map[string]any{
			"snapVersion": p.SnapVersion,
			"rootfsBytes": refs.RootfsSizeBytes,
			"memBytes":    refs.MemSizeBytes,
		}

	case "template.snapshot":
		var p templateSnapshotReq
		_ = json.Unmarshal(c.Payload, &p)
		// Serialize on templateName: two builders snapshotting into the
		// SAME /var/platinum/data/snapshot-templates/<name>/ dir would race
		// the os.RemoveAll → MkdirAll → CH-snapshot sequence and corrupt
		// the on-disk artifact (audit P1). Sandbox-id-keyed serialization
		// only protected against same-sandbox parallel snapshot, not the
		// real risk: cross-sandbox same-template clobber.
		muT, releaseT := snapTemplateLock("tplsnap:" + p.TemplateName)
		muT.Lock()
		res, err := snapshotTemplate(p.SandboxID, p.TemplateName, p.KeepPageCache, p.Densify, p.Compact, p.ZeroHoles)
		releaseT()
		if err != nil {
			errMsg = err.Error()
		} else {
			result = res
		}
		stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "deleted"}

	case "template.build_from_spec":
		var p struct {
			TemplateID   string           `json:"templateId"`
			TemplateName string           `json:"templateName"`
			BaseImage    string           `json:"baseImage"`
			Steps        []map[string]any `json:"steps"`
			Entrypoint   string           `json:"entrypoint"`
			ReadyCmd     string           `json:"readyCmd"`
			SizeMb       int              `json:"sizeMb"`
			MaxSizeMb    int              `json:"maxSizeMb"`
			RootfsPath   string           `json:"rootfsPath"`
			CacheScope   string           `json:"cacheScope"` // the org's RUN --mount=type=cache dir (build_cache.go)
			Store        string           `json:"store"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if err := refuseOwnStore(p.Store); err != nil {
			errMsg = err.Error()
			result = map[string]any{"templateId": p.TemplateID, "buildLogs": errMsg}
			break
		}
		build, done, err := startBuilder(ctx, p.TemplateID, "")
		defer done()
		var logs string
		switch {
		case err != nil:
		case buildInVM():
			logs, err = buildTemplateInVM(build.ctx, buildVMRequest{Op: c.Op, TemplateID: p.TemplateID, TemplateName: p.TemplateName,
				BaseImage: p.BaseImage, Steps: p.Steps, Entrypoint: p.Entrypoint, SizeMb: p.SizeMb, MaxSizeMb: p.MaxSizeMb}, "", p.RootfsPath)
		default:
			logs, err = buildTemplateFromSpec(p.TemplateID, p.CacheScope, p.TemplateName, p.BaseImage, p.Steps, p.Entrypoint, p.SizeMb, p.MaxSizeMb, p.RootfsPath)
		}
		built := map[string]any{"templateId": p.TemplateID, "buildLogs": logs}
		if err == nil {
			built, err = finishBuild(ctx, build, p.TemplateID, p.RootfsPath, logs)
		}
		if err != nil {
			errMsg = err.Error()
		}
		result = built
		stampBuildActive(result, p.TemplateID)

	case "template.build_from_context":
		// Build a template from an UPLOADED build context (a .tar.gz in S3,
		// staged by the CP's /v1/templates/from-build). Download it, then build
		// exactly like from-spec (podman build + template-from-docker.sh). This
		// is the build-from-Dockerfile path: the caller ships a Dockerfile +
		// files (incl. large baked binaries) we can't express as inline steps.
		var p struct {
			TemplateID   string `json:"templateId"`
			TemplateName string `json:"templateName"`
			ContextS3Key string `json:"contextS3Key"`
			Dockerfile   string `json:"dockerfile"`
			Entrypoint   string `json:"entrypoint"`
			SizeMb       int    `json:"sizeMb"`
			MaxSizeMb    int    `json:"maxSizeMb"`
			RootfsPath   string `json:"rootfsPath"`
			CacheScope   string `json:"cacheScope"` // the org's RUN --mount=type=cache dir (build_cache.go)
			// The build's variables and their fingerprint (build_env.go).
			BuildEnv     map[string]string `json:"buildEnv"`
			BuildEnvKey  string            `json:"buildEnvKey"`
			BuildSecrets []string          `json:"buildSecrets"` // the names marked secret
			// "railpack" for an app that names no Dockerfile (build_railpack.go).
			Builder string `json:"builder"`
			Store   string `json:"store"` // "own" for a store of its own (build_store.go)
		}
		_ = json.Unmarshal(c.Payload, &p)
		if s3Client == nil {
			errMsg = "build_from_context: S3 not configured on this host"
			result = map[string]any{"templateId": p.TemplateID, "buildLogs": errMsg}
			break
		}
		railpack, done, err := startBuilder(ctx, p.TemplateID, p.Builder)
		defer done()
		var logs string
		var store *buildStore
		if err == nil {
			store, p.Dockerfile, err = startBuildStore(p.Store, p.Dockerfile, railpack)
		}
		if err == nil {
			env := buildEnv{p.BuildEnv, p.BuildEnvKey, p.BuildSecrets}
			if buildInVM() {
				logs, err = buildTemplateInVM(railpack.ctx, buildVMRequest{Op: c.Op, TemplateID: p.TemplateID, TemplateName: p.TemplateName,
					Builder: p.Builder, Dockerfile: p.Dockerfile, Entrypoint: p.Entrypoint, SizeMb: p.SizeMb, MaxSizeMb: p.MaxSizeMb, Env: env}, p.ContextS3Key, p.RootfsPath)
			} else {
				logs, err = buildTemplateFromContext(ctx, p.TemplateID, p.CacheScope, p.TemplateName, p.ContextS3Key, p.Dockerfile, p.Entrypoint, railpack, store, env, p.SizeMb, p.MaxSizeMb, p.RootfsPath)
			}
			err = store.explain(err, logs)
		}
		built := map[string]any{"templateId": p.TemplateID, "buildLogs": logs}
		if err == nil {
			built, err = finishBuild(ctx, railpack, p.TemplateID, p.RootfsPath, logs)
		}
		if err != nil {
			errMsg = err.Error()
		}
		result = built
		stampBuildActive(result, p.TemplateID)

	case "template.build_from_git":
		// Build a template from a PUBLIC git repo: clone it, then build a
		// Dockerfile (present or given path) or a nixpacks-auto-detected one,
		// then hand the local image to template-from-docker.sh. Same shape as
		// build_from_context, but the source is a clone (no S3 needed to build).
		var p struct {
			TemplateID   string `json:"templateId"`
			TemplateName string `json:"templateName"`
			Repo         string `json:"repo"`
			Ref          string `json:"ref"`
			Subdir       string `json:"subdir"`
			Dockerfile   string `json:"dockerfile"`
			Commit       string `json:"commit"` // build exactly this one; empty = ref's tip
			Token        string `json:"token"`
			SizeMb       int    `json:"sizeMb"`
			MaxSizeMb    int    `json:"maxSizeMb"`
			RootfsPath   string `json:"rootfsPath"`
			CacheScope   string `json:"cacheScope"` // the org's RUN --mount=type=cache dir (build_cache.go)
			// The build's variables and their fingerprint (build_env.go).
			BuildEnv     map[string]string `json:"buildEnv"`
			BuildEnvKey  string            `json:"buildEnvKey"`
			BuildSecrets []string          `json:"buildSecrets"` // the names marked secret
			// "railpack" for an app that names no Dockerfile (build_railpack.go).
			Builder string `json:"builder"`
			Store   string `json:"store"` // "own" for a store of its own (build_store.go)

			TokenSealed json.RawMessage `json:"tokenSealed"` // the token is asked for (repo_token.go)
		}
		_ = json.Unmarshal(c.Payload, &p)
		railpack, done, err := startBuilder(ctx, p.TemplateID, p.Builder)
		defer done()
		var logs string
		var store *buildStore
		if err == nil {
			store, p.Dockerfile, err = startBuildStore(p.Store, p.Dockerfile, railpack)
		}
		env := buildEnv{p.BuildEnv, p.BuildEnvKey, p.BuildSecrets}
		repoToken := repoTokenOf(c.ID, p.Token, p.TokenSealed)
		if err == nil && buildInVM() {
			logs, err = buildTemplateInVM(railpack.ctx, buildVMRequest{Op: c.Op, TemplateID: p.TemplateID, TemplateName: p.TemplateName,
				Repo: p.Repo, Ref: p.Ref, Commit: p.Commit, Subdir: p.Subdir, RepoToken: repoToken, Builder: p.Builder, Dockerfile: p.Dockerfile,
				SizeMb: p.SizeMb, MaxSizeMb: p.MaxSizeMb, Env: env}, "", p.RootfsPath)
		} else if err == nil {
			logs, err = buildTemplateFromGit(ctx, p.TemplateID, p.CacheScope, p.TemplateName, p.Repo, p.Ref, p.Commit, p.Subdir, p.Dockerfile, repoToken, railpack, store, env, p.SizeMb, p.MaxSizeMb, p.RootfsPath)
			err = store.explain(err, logs)
		}
		built := map[string]any{"templateId": p.TemplateID, "buildLogs": logs}
		if err == nil {
			built, err = finishBuild(ctx, railpack, p.TemplateID, p.RootfsPath, logs)
		}
		if err != nil {
			errMsg = err.Error()
		}
		result = built
		stampBuildActive(result, p.TemplateID)

	case "template.build_from_image":
		var p struct {
			TemplateID   string `json:"templateId"`
			TemplateName string `json:"templateName"`
			Image        string `json:"image"`
			Entrypoint   string `json:"entrypoint"`
			SizeMb       int    `json:"sizeMb"`
			MaxSizeMb    int    `json:"maxSizeMb"`
			RootfsPath   string `json:"rootfsPath"`
			Store        string `json:"store"` // "own" for a store of its own (build_store.go)
			Login        bool   `json:"login"` // the image is pulled with a login (registry_login.go)
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.Login && registryLoginCapability() == 0 {
			errMsg = noRegistryLogin
			result = map[string]any{"templateId": p.TemplateID, "buildLogs": errMsg}
			break
		}
		build, done, err := startBuilder(ctx, p.TemplateID, "")
		defer done()
		var logs string
		var store *buildStore
		loginOf := ""
		if p.Login {
			loginOf = c.ID
		}
		if err == nil {
			store, p.Image, err = startBuildStore(p.Store, p.Image, nil)
		}
		if err == nil && buildInVM() {
			logs, err = buildTemplateInVM(build.ctx, buildVMRequest{Op: c.Op, TemplateID: p.TemplateID, TemplateName: p.TemplateName,
				Image: p.Image, LoginOf: loginOf, Entrypoint: p.Entrypoint, SizeMb: p.SizeMb, MaxSizeMb: p.MaxSizeMb}, "", p.RootfsPath)
		} else if err == nil {
			logs, err = buildTemplateFromImage(ctx, p.TemplateID, p.TemplateName, p.Image, p.Entrypoint, loginOf, store, p.SizeMb, p.MaxSizeMb, p.RootfsPath)
			err = store.explain(err, logs)
		}
		built := map[string]any{"templateId": p.TemplateID, "buildLogs": logs}
		if err == nil {
			built, err = finishBuild(ctx, build, p.TemplateID, p.RootfsPath, logs)
		}
		if err != nil {
			errMsg = err.Error()
		}
		result = built
		stampBuildActive(result, p.TemplateID)

	case "template.build_cancel":
		// User cancelled an in-flight build (POST /v1/templates/:id/cancel). SIGKILL
		// the tracked build process group(s) for this templateId — the whole tree
		// (podman → buildah → tar/mkfs, incl. scopes escaped to system.slice, since
		// signals follow ancestry). Idempotent: no live pgroup → 0 killed → still
		// 'done' (the build already finished / never ran here / a duplicate cancel).
		// The CP has already flipped the template to 'failed', so the killed build's
		// own completion lands as a no-op ratify against a non-'building' row.
		var p struct {
			TemplateID string `json:"templateId"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		killed := cancelTemplateBuild(p.TemplateID)
		log.Printf("[host-agent] template.build_cancel template=%s killed=%d pgroup(s)", p.TemplateID, killed)
		result = map[string]any{"templateId": p.TemplateID, "killed": killed}

	case "template.drop_snapshot":
		// A stateful template was rebuilt — its warm snapshot here reflinks the
		// OLD rootfs and would keep serving stale code to every fork. Remove it;
		// the heartbeat's snapshotTemplates scan stops reporting it and spawns
		// cold-boot the new rootfs until the CP's re-capture lands.
		var p struct {
			Name string `json:"name"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.Name == "" || strings.ContainsAny(p.Name, "/.") {
			errMsg = "invalid snapshot name"
		} else {
			dir := filepath.Join(dataRoot, "snapshot-templates", p.Name)
			if err := os.RemoveAll(dir); err != nil {
				errMsg = err.Error()
			} else {
				log.Printf("[host-agent] dropped snapshot-template %s (stale after rebuild)", p.Name)
				result = map[string]any{"dropped": p.Name}
				// Its burst captures (cpu_burst.go) hold the same image: a rebuild,
				// a template delete, a purge or an org erasure drops them with it.
				for _, b := range burstCaptureNames(filepath.Join(dataRoot, "snapshot-templates"), p.Name) {
					if err := os.RemoveAll(filepath.Join(dataRoot, "snapshot-templates", b)); err != nil {
						errMsg = err.Error()
					} else {
						log.Printf("[host-agent] dropped snapshot-template %s with %s", b, p.Name)
					}
				}
			}
		}

	case "template.materialize":
		// Pre-assemble a template's rootfs.ext4 on THIS host, so the first
		// sandbox that lands here does not pay for it inside a user's session.
		//
		// Measured on prod 2026-08-05: the FIRST create of a template generation
		// on a host costs p50 11.03s / p95 13.57s, against p50 1.57s for every
		// create after it — and the cost is NOT S3. 89% of slow materializes had
		// s3_hit=0 bytes_fetched=0: the chunks were already local and the time
		// went into reflink-assembling ~20480 of them into a 20 GiB file. Kortix
		// spawned from 86 distinct template generations in 7 days and the
		// scheduler only prefers hosts that already hold the rootfs, so a fresh
		// generation is a lottery whose winner pays ~11s of somebody's session.
		//
		// Deliberately NOT the stateful/snapshot path — this is the plain
		// chunked rootfs, the same assembly sandbox.create already performs.
		//
		// Idempotent: MaterializeFrom is a no-op only when the existing bytes
		// match the current manifest. At-least-once delivery still costs one HEAD,
		// while a stale reused path is repaired before we report success.
		var materialize templateMaterializeFn
		if casMat != nil {
			materialize = casMat.MaterializeFrom
		}
		materialized, err := runTemplateMaterializeCommand(chunkclass.With(ctx, chunkclass.Labels{Class: chunkclass.Template, Cause: chunkclass.CauseMaterialize}), c.Payload, materialize)
		if err != nil {
			errMsg = err.Error()
		} else {
			result = materialized
		}

	case "template.evict":
		// Targeted rootfs eviction for the admin "purge org storage" op. Unlike
		// the periodic sweepUnusedTemplateRootfs (atime/staleness-gated, ~1/run),
		// this removes a SPECIFIC template dir by name NOW, so an operator can
		// reclaim an org's storage promptly instead of over hours. The CP only
		// enqueues this for a template it has already deprecated + confirmed has
		// zero live sandbox refs, so it's authoritative — no S3-backing proof
		// needed here (chunks stay in cas-chunks and re-materialize on any future
		// spawn; the follow-up cas.gc op reclaims the now-orphaned ones). Removes
		// the whole templates/<dir> (rootfs.ext4 + .manifest-etag sidecar), same
		// as the heartbeat reapTemplates path. Idempotent: a missing dir is a
		// no-op, so at-least-once redelivery is safe. With
		// serializeTemplateEviction (flags.template_eviction_serialized) it waits
		// up to 100 s for a CAS materialization writing the dir, then moves the
		// dir to vms-trash (template_evict.go); the result's deferredMs says how
		// long it waited.
		var p struct {
			Name                      string `json:"name"`
			SerializeTemplateEviction bool   `json:"serializeTemplateEviction"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.Name == "" || p.Name == "_kernel" || strings.ContainsAny(p.Name, "/\\") || strings.Contains(p.Name, "..") {
			errMsg = "template.evict: invalid template dir name"
		} else {
			dir := filepath.Join(dataRoot, "templates", p.Name)
			if waited, err := evictTemplateCommand(ctx, dir, p.SerializeTemplateEviction); err != nil {
				errMsg = err.Error()
			} else {
				log.Printf("[host-agent] template.evict %s → rootfs dir removed after %s waiting for a writer (chunks kept; cas.gc reclaims orphans)", p.Name, waited)
				res := map[string]any{"evicted": p.Name}
				if ms := deferredMs(waited); ms > 0 {
					res["deferredMs"] = ms
				}
				result = res
			}
		}

	case "cas.gc":
		// On-demand CAS chunk GC. Same casGC the daily sweep runs (gc.go), but
		// triggered NOW — the admin purge-storage op enqueues this AFTER the
		// template.evict + sandbox.delete ops on a host drop their rootfs
		// reflinks, so the chunks those rootfs files uniquely referenced are
		// reclaimed within seconds instead of waiting up to 24 h for the next
		// periodic run. Fail-closed + 24 h chunk safety window are enforced
		// inside casGC, so a wrongly-swept chunk just re-fetches from S3 on the
		// next materialize — never data loss.
		if s3Client == nil {
			errMsg = "cas.gc: S3 not configured on this host (PT_S3_* unset)"
		} else if st, err := casGCRun(false); err != nil {
			errMsg = fmt.Sprintf("cas.gc: %v", err)
		} else {
			result = map[string]any{"casGc": "ran", "stats": st}
		}

	case "template.chunkify":
		// Migrate a legacy host-pinned template to chunked CAS without
		// rebuilding from the source image. Reads the existing rootfs.ext4
		// at rootfsPath, chunk-uploads to S3, returns manifest fields. The
		// CP's complete handler persists those fields the same way it does
		// for template.build_from_image — and clears hostId so the template
		// becomes any-host-spawnable.
		var p struct {
			TemplateID string `json:"templateId"`
			RootfsPath string `json:"rootfsPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		// Gate the chunk-upload (multi-GB rootfs → S3).
		heavyOpsGate.acquire(true)
		defer heavyOpsGate.release(true)
		if p.TemplateID == "" || p.RootfsPath == "" {
			errMsg = "chunkify: templateId + rootfsPath required"
		} else if _, err := os.Stat(p.RootfsPath); err != nil {
			errMsg = fmt.Sprintf("chunkify: rootfs %s not on this host: %v", p.RootfsPath, err)
		} else if extra := maybeChunkUpload(ctx, p.TemplateID, p.RootfsPath); extra == nil {
			errMsg = "chunkify: upload failed (S3 not configured or upload error — see host-agent logs)"
			result = map[string]any{"templateId": p.TemplateID}
		} else {
			result = map[string]any{"templateId": p.TemplateID, "rootfsPath": p.RootfsPath}
			for k, v := range extra {
				result.(map[string]any)[k] = v
			}
		}

	case "template.patch":
		// General template-patch fast path: derive a NEW template from a source by
		// replacing N files inside its rootfs (CAS delta, NO podman rebuild). See
		// patchTemplateFiles. STATEFUL templates additionally get their warm snapshot
		// dropped + re-captured by the CP (template.drop_snapshot).
		var p struct {
			TemplateID           string `json:"templateId"`
			SourceTemplateID     string `json:"sourceTemplateId"`
			SourceManifestS3Key  string `json:"sourceManifestS3Key"`
			SourceTotalSizeBytes int64  `json:"sourceTotalSizeBytes"`
			Files                []struct {
				S3Key     string `json:"s3Key"`
				GuestPath string `json:"guestPath"`
				Mode      uint32 `json:"mode"`
			} `json:"files"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		files := make([]patchFile, len(p.Files))
		for i, f := range p.Files {
			files[i] = patchFile{S3Key: f.S3Key, GuestPath: f.GuestPath, Mode: f.Mode}
		}
		// Gate the per-file S3 downloads + ext4 rewrites (CAS delta).
		heavyOpsGate.acquire(true)
		defer heavyOpsGate.release(true)
		// Billed from here (buildActiveMs, see stampBuildActive): not the wait
		// for the gate.
		patchFrom := time.Now()
		extra, err := patchTemplateFiles(ctx, p.TemplateID, p.SourceTemplateID, p.SourceManifestS3Key, p.SourceTotalSizeBytes, files)
		if err != nil {
			errMsg = err.Error()
			result = map[string]any{"templateId": p.TemplateID, "buildLogs": errMsg}
		} else {
			result = map[string]any{"templateId": p.TemplateID}
			for k, v := range extra {
				result.(map[string]any)[k] = v
			}
		}
		result.(map[string]any)["buildActiveMs"] = time.Since(patchFrom).Milliseconds()

	case "template.boot_test":
		// On-demand re-run of the build-time boot-test gate against an existing
		// rootfs on this host. Same bootTestTemplate the build handlers gate on
		// (spins a throwaway VM, confirms the guest vsock/in-VM agent comes up,
		// tears it down). Lets ops re-verify a template's bootability without a
		// rebuild, and is how the gate is adversarially verified in prod (boot a
		// deliberately-broken rootfs → expect fail; a good one → expect pass).
		var p struct {
			TemplateID string `json:"templateId"`
			RootfsPath string `json:"rootfsPath"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		if p.RootfsPath == "" {
			errMsg = "boot_test: rootfsPath required"
		} else if _, statErr := os.Stat(p.RootfsPath); statErr != nil {
			errMsg = fmt.Sprintf("boot_test: rootfs %s not on this host: %v", p.RootfsPath, statErr)
		} else if btErr := bootTestTemplate(p.TemplateID, p.RootfsPath); btErr != nil {
			errMsg = btErr.Error()
			result = map[string]any{"templateId": p.TemplateID, "bootTest": "failed", "reason": btErr.Error()}
		} else {
			result = map[string]any{"templateId": p.TemplateID, "bootTest": "passed"}
		}

	case "sandbox.restore_clone":
		var p struct {
			SandboxID    string            `json:"sandboxId"`
			TemplateName string            `json:"templateName"`
			Cpu          int               `json:"cpu"`
			RamMb        int               `json:"ramMb"`
			EnvVars      map[string]string `json:"envVars"`
			// Same create-time policy as sandbox.create; restoreClone applies it
			// while the TAP is still off the bridge.
			Egress *egresspolicy.Wire `json:"egress,omitempty"`
			// The org has restoreFastNet (CP restoreFastNetEnabled): skip the shell
			// MAC stamp for a native agent. Absent = false = the stamp, as before.
			FastNet bool `json:"fastNet,omitempty"`
			// The org's restore CPU headroom (CP restoreCpuHeadroomFor): CPUs the
			// VM's scope may use above its vCPUs until its prefault is done
			// (restore_cpu_headroom.go). Absent = 0 = the scope's cap as before.
			CpuHeadroom int `json:"cpuHeadroom,omitempty"`
			// The org's exec priority (CP restoreExecPriorityEnabled): the
			// control plane's RPCs to the new guest raise its scope's cpu.weight
			// while they run, for its first seconds (exec_priority.go). Absent =
			// false = the weight as launched.
			ExecPriority bool `json:"execPriority,omitempty"`
			// A burst VM (CP sandboxBurstVcpus, cpu_burst.go): the vCPU threads
			// the capture named by templateName has, above its charge (cpu). Its
			// scope is weighted as cpu and capped at these. Absent = 0 = a VM of
			// its charge, as before.
			CpuMax int `json:"cpuMax,omitempty"`
			// The org's holes served natively (CP restoreHolesNativeEnabled): the
			// restore's CH registers only the snapshot's data with its
			// userfaultfd, and the kernel serves the holes (holes_native.go).
			// Absent = false = the whole of guest RAM registered, as before.
			HolesNative bool `json:"holesNative,omitempty"`
			// The org's deferred guest chores (CP restoreDeferGuestChoresEnabled):
			// the /tmp migration and the guest baseline start a second after the
			// restore is done, past the create's first command (guest_chores.go).
			// Absent = false = they start at once, as before.
			DeferChores bool `json:"deferChores,omitempty"`
			// Wake-up list refinement (CP flags.template_hot_refine): up to this
			// many restores of an image with a list also record their misses
			// into it (template_hot_refine.go). Absent = 0 = off, as before.
			HotRefine int `json:"hotRefine,omitempty"`
			// The org the sandbox is for: a mapped restore maps that org's own image (restore_mmap.go).
			OrgID string `json:"orgId,omitempty"`
			// The org's one-trip restore (CP restoreOneTripPayload): the guest's
			// reseed, network move, env and identity in one restore_init, the move
			// without a link bounce (restore_one_trip.go). Absent = false = the
			// requests as before.
			OneTrip bool `json:"oneTrip,omitempty"`
		}
		_ = json.Unmarshal(c.Payload, &p)
		ip, err := restoreCloneOpts(p.SandboxID, p.TemplateName, p.Cpu, p.RamMb, p.EnvVars, p.Egress, p.FastNet, p.CpuHeadroom, p.ExecPriority, p.CpuMax, p.HolesNative, p.DeferChores, p.HotRefine, p.OrgID, p.OneTrip)
		if err != nil {
			errMsg = err.Error()
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "failed-start", "errorMessage": errMsg}
		} else {
			// restoreClone overlaps any public-trust import with its mandatory
			// network/IP readiness work and returns only after both are done.
			stateUpdate = map[string]any{"sandboxId": p.SandboxID, "state": "running", "internalIp": ip}
		}

	default:
		if res, msg, ok := handleVolCommand(ctx, c); ok {
			result, errMsg = res, msg
			break
		}
		errMsg = "unknown op: " + c.Op
	}
	// A boot's mounted volume reports, carried by this completion (vol_carry.go).
	var volCarriedOut *volCarriedSet
	if volCarryTake != nil {
		result, volCarriedOut = volCarryResult(volCarryTake(), result, errMsg == "" && stateUpdate["state"] == "running")
	}

	status := "done"
	if errMsg != "" {
		status = "failed"
		// Surface command failures in error tracking (Better Stack). Until now a
		// failed command only set errMsg (returned to the CP + logged locally), so
		// real infra failures — s3.upload deadline-exceeded, podman build errors,
		// disk-full — never reached the error tracker and festered invisibly (the
		// 2026-07-21 archive-storm went unseen for exactly this reason). Tagged by
		// op so Better Stack groups them; obsFilterNoise drops the known-benign.
		// ...but a TENANT's broken input is not an infra failure and must not page
		// us. 2026-08-11: Kortix's template did FROM kortix/kortix-sandbox:selfhost-local,
		// a tag that is not published, so every build died pulling THEIR base image:
		//
		//   Error: creating build container: initializing source
		//   docker://kortix/kortix-sandbox:selfhost-local: reading manifest
		//   selfhost-local in docker.io/kortix/kortix-sandbox:
		//   requested access to the resource is denied
		//
		// 11 of these paged on-call in 70 minutes. The control plane already knew
		// better — api/hosts.ts classifies it via isTenantBuildFault(errorMessage,
		// buildLogs) and files it 'warn', unretried. But that judgement lived ONLY
		// on the CP, while the page is raised HERE, so the two disagreed about the
		// same failure and the noisy one won.
		//
		// The host holds the build output, so it can tell the difference itself.
		// Keep the mirror narrow and keep it honest: only the tenant-input shapes,
		// and only for build ops. Everything else — s3 deadlines, disk-full, podman
		// broken on this host — still pages, which is why this call site exists
		// (the 2026-07-21 archive storm festered invisibly without it).
		//
		// AND ONE MORE NARROWING, on repetition rather than on class. A FROZEN
		// capture tripping the integrity gate is real damage and pages — that
		// judgement is unchanged. What changed is that it pages ONCE per sandbox per
		// damage shape: prod node-1 2026-08-29/30 turned one sandbox's permanently
		// failing backup into 1428 identical pages in 9.4h (100% of the host's alert
		// volume), and page 1428 carried exactly what page 1 did. See
		// admitFrozenCaptureRefusalPage — a different box or a different findings
		// signature still pages immediately, and every suppressed occurrence is still
		// written to the journal.
		//
		// AND the guest-address refusal, on the same mirror argument as the tenant
		// build fault: the CP files it warn (start_replace_needed) and re-places the
		// box on a host where the address is free, so a page here can only tell
		// on-call about work the next start already does. See
		// isGuestIPConflictRefusal.
		//
		// Evaluated LAST, and only via &&'s short-circuit, so the window is opened
		// only for a refusal that would genuinely have paged: recording a page that
		// another predicate then silenced would start a 6h silence nobody was told
		// about.
		// AND a backup deferred at the data-disk headroom floor: the host is at
		// the floor, which the CP's cordon and disk alerts already report, and
		// every due sandbox would otherwise page once per attempt. The CP files
		// it warn. See isDataDiskHeadroomDeferral.
		// AND a cas.gc that aborted fail-closed on an S3/CP timeout: nothing was
		// deleted and the next run starts over. See isTransientCasGcAbort.
		if !isTenantBuildInputFault(c.Op, errMsg, result) && !isDeferredNotFailed(c.Op, errMsg) &&
			!isSelfHealingCaptureRefusal(c.Op, errMsg) && !isSubjectGoneFailure(c.Op, errMsg) &&
			!isGuestIPConflictRefusal(errMsg) && !isDataDiskHeadroomDeferral(c.Op, errMsg) &&
			!isTransientCasGcAbort(c.Op, errMsg) && !isTemplateVolumeRefusal(result) && !isVolumeBusyRefusal(result) &&
			!isVolumeSubjectGone(c.Op, result) && !isVolumeCallerRefusal(c.Op, result) && !isOptionalVolumeAttach(c.Op, c.Payload) {
			if page, suppressed := admitFrozenCaptureRefusalPage(c.Op, errMsg); page {
				kv := map[string]string{"op": c.Op, "commandId": c.ID}
				if reason := gitCloneFailureReason(c.Op, c.Payload, errMsg, result); reason != "" {
					kv["gitFailureReason"] = reason
				}
				if suppressed > 0 {
					// The page that reopens a window has to carry what happened during
					// it, or the gap reads as "it stopped" instead of "it never did".
					kv["suppressedRepeats"] = strconv.Itoa(suppressed)
				}
				told := reportedError(c, errMsg)
				if told != errMsg && obsIsNoise(errMsg) {
					// The words obsFilterNoise goes by are no longer in it.
					logWarn(fmt.Errorf("host-command %s failed: %s", c.Op, told), "host-command", kv)
				} else {
					captureErr(fmt.Errorf("host-command %s failed: %s", c.Op, told), "host-command", kv)
				}
			}
		}
	}
	body := map[string]any{
		"commandId":    c.ID,
		"status":       status,
		"result":       result,
		"errorMessage": errMsg,
	}
	if stateUpdate != nil {
		body["sandboxStateUpdate"] = stateUpdate
	}
	// Retry lost completions: a completion that dies in transit leaves the CP
	// thinking the command is still executing → visibility-timeout failure +
	// reconciler reaping a VM that's actually FINE. The complete endpoint is
	// idempotent (first-write-wins), so retrying is safe.
	// volMountedHandled: the control plane applied the mounted reports this
	// completion carries (vol_carry.go); an older one does not say so.
	var ack struct {
		VolMountedHandled bool `json:"volMountedHandled"`
	}
	post := func() error {
		return postJSON(fmt.Sprintf("/internal/hosts/%s/commands/complete", hostID), body, &ack)
	}
	// Once the CP has the new state, a cell's peers learn it on this host's
	// next beat: ask for that beat now (beatEarlyForCell). A no-op for every
	// microVM and for a completion that carries no state.
	delivered := func() {
		if sid, _ := stateUpdate["sandboxId"].(string); sid != "" {
			beatEarlyForCell(sid)
		}
	}
	// complete_retry.go: the first retry after 100 ms, the window as long as before.
	cerr := postCompleteWithRetry(post, time.Sleep)
	// The guest's caps go out after the completion, never in front of it
	// (volBootCapsAfterComplete).
	if status == "done" {
		go volBootCapsAfterComplete(c.Op, c.ID, stateUpdate)
	}
	if cerr == nil {
		delivered()
		volCarryDelivered(volCarriedOut, ack.VolMountedHandled, true)
	} else {
		// The control plane is down for longer than the retries above (a
		// restart): keep resending in the background. A completion that
		// never lands leaves the row in_progress until its visibility
		// timeout (30 min for a backup), and every later command on the
		// sandbox waits behind it, sandbox.delete included: the deleted
		// row sat in 'stopping' for that long.
		log.Printf("[host-agent] complete not delivered cmd=%s op=%s: %v; resending in the background", c.ID, c.Op, cerr)
		go func() {
			if err := redeliverCompletion(post, completeRedeliverFor, time.Sleep); err != nil {
				log.Printf("[host-agent] complete LOST after retries cmd=%s op=%s: %v", c.ID, c.Op, err)
				volCarryDelivered(volCarriedOut, false, false)
			} else {
				log.Printf("[host-agent] complete delivered late cmd=%s op=%s", c.ID, c.Op)
				delivered()
				volCarryDelivered(volCarriedOut, ack.VolMountedHandled, false)
			}
		}()
	}
}

// completeRedeliverFor bounds the background resend of a completion: past
// the longest visibility timeout the control plane has failed the command
// itself, and a late completion only matches nothing.
var completeRedeliverFor = 30 * time.Minute

// redeliverCompletion resends a completion until the control plane takes
// it, refuses it outright (a 4xx other than 429: it answered, and the same
// body gets the same answer), or the window closes.
func redeliverCompletion(post func() error, window time.Duration, sleep func(time.Duration)) error {
	var waited time.Duration
	backoff := 2 * time.Second
	for {
		err := post()
		if err == nil {
			return nil
		}
		var se *httpStatusError
		if errors.As(err, &se) && se.status >= 400 && se.status < 500 && se.status != http.StatusTooManyRequests {
			return err
		}
		if waited >= window {
			return err
		}
		sleep(backoff)
		waited += backoff
		if backoff *= 2; backoff > 30*time.Second {
			backoff = 30 * time.Second
		}
	}
}

// ───────────────────────── Cloud Hypervisor ─────────────────────────

// startVM returns (internalIP, error).
//
// egress is the sandbox's network policy as the control plane replayed it, nil
// when it sent none. It is a PARAMETER rather than a lookup because the caller
// may invoke this several times for one command (the boot retry loop below gets a
// fresh TAP each attempt) while a concurrent command for the same sandbox is
// running its own bring-up — see the note above applyEgressPolicyToTap.
func startVM(sandboxID string, cpu, ramMb, gpus, diskGb int, kernelPath, rootfsPath string, vsockCid uint32, egress *egresspolicy.Wire) (string, error) {
	return startVMAt(sandboxID, cpu, ramMb, gpus, diskGb, kernelPath, rootfsPath, vsockCid, -1, egress)
}

// startVMAt is startVM on a pool address the caller already holds (ipIdx >= 0)
// instead of a fresh allocIP. The address stays the caller's on failure: it is
// never released here, so the caller can put its reservation back.
func startVMAt(sandboxID string, cpu, ramMb, gpus, diskGb int, kernelPath, rootfsPath string, vsockCid uint32, ipIdx int, egress *egresspolicy.Wire) (string, error) {
	// Defense-in-depth: the control plane picks vsockCid via Math.random and
	// has no per-host collision check. If two new sandboxes ever land on the
	// same host with the same CID, the second CH would either fail to bind
	// or — worse — bind a different vsock device on the same CID and let one
	// guest dial another guest's invm-agent. Reject early if we already
	// track a VM with this CID.
	vmsMu.Lock()
	for existingID, v := range vms {
		if v.vsockCid == vsockCid && existingID != sandboxID {
			vmsMu.Unlock()
			return "", fmt.Errorf("vsock CID %d already in use by %s", vsockCid, existingID)
		}
	}
	vmsMu.Unlock()
	// A cold boot has cpu vCPUs, or the burst its create asked for
	// (cpu_burst.go): bootCPU vCPUs, weighted as cpu and capped at them. Any
	// earlier restore's burst is replaced.
	bootCPU := setVMBurst(sandboxID, cpu, coldBurstFloor(burstAskFor(sandboxID), gpus, burstHostCPUs()))
	if bootCPU > cpu {
		log.Printf("[host-agent] %s cold boot: burst VM, %d vCPU threads charged as %d", sandboxID, bootCPU, cpu)
	}

	// Pre-flight: kernel + rootfs must exist on THIS host. Templates are
	// host-local in v1; the scheduler doesn't know which hosts have which
	// templates. Without these checks we'd fail deep inside CH with a
	// "kernel not found" or generic cp failure, surface "ch start: ..." to
	// the user, and leave them guessing.
	if _, err := os.Stat(kernelPath); err != nil {
		return "", fmt.Errorf("template kernel %s missing on this host (not built here): %w", kernelPath, err)
	}
	// A root volume boots from its device: no template copy, no resize.
	rootDev, rootVol := volRootDisk(sandboxID)
	if rootVol {
		if err := volEnsureNode(rootDev); err != nil {
			return "", fmt.Errorf("root volume node: %w", err)
		}
		rootfsPath, diskGb = rootDev.NodePath, 0
	} else if _, err := os.Stat(rootfsPath); err != nil {
		return "", fmt.Errorf("template rootfs %s missing on this host (not built here): %w", rootfsPath, err)
	}

	tSV := time.Now()
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, chPerVMPrivateDirPerm()); err != nil {
		return "", err
	}
	// CH's launcher starts now, behind a gate (chprelaunch.go), so systemd builds
	// its scope while the rootfs is cloned and the TAP is set up: ~25 ms of every
	// create. A launch with GPUs keeps the classic path, because the limit it pins
	// guest RAM under goes in front of the privilege drop (withPinLimit).
	chLog := openLogShared(jailDir, "ch.log")
	var pre *chPrelaunch
	if gpus == 0 {
		pre = prelaunchCH(sandboxID, cpu, ramMb, nil, chLog)
	}
	if pre != nil {
		defer pre.abort() // every exit before the release; a no-op after it
	}
	apiSock := filepath.Join(jailDir, "api.sock")
	overlayPath := filepath.Join(jailDir, "rootfs.ext4")
	if rootVol {
		overlayPath = rootfsPath
	}
	// Stale unix sockets from a kill -9'd CH would make the new CH fail
	// with EADDRINUSE before it loads the kernel. Belt-and-braces — same
	// fix that lives in restoreVM. Caught the wave-7 host-loss recovery
	// path; the kill-and-rebuild flow leaves these around.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))
	// Reset memory provenance. startVM is the cold-boot primitive: every caller
	// — create, disk-only resume, restore_from_backup, the build rollback, the
	// snapshot path, boottest — brings up a VM whose RAM is fully resident from
	// the first instruction. The `resumed-ondemand` marker means the opposite
	// ("this session's RAM is demand-paged out of a snapshot file"), and it is
	// keyed on jailDir, which a cold boot REUSES.
	//
	// MEASURED on prod 2026-08-20, sbx_01M0G4HXCM32BX5R1GPYZDYC1H on ams-1: an
	// ondemand resume at 21:41:16 wrote the marker; restore_from_backup cold-
	// booted into the same jailDir at 21:43:09 and cleared nothing; the stop at
	// 21:45:19 saw the stale marker, waited the full 2m45s prefault budget for
	// a confirmation a cold-booted VM can never emit, and DISCARDED THE GUEST'S
	// RAM. Every stop after a real ondemand resume that day drained in 0ms —
	// the only one that hit the gate was the one behind a cold boot.
	//
	// The clear belongs HERE rather than in each caller because that is what
	// failed: loadAndResume's disk-only branch remembered, restore_from_backup
	// did not, and nothing made the next cold-boot path remember either.
	_ = os.Remove(ondemandMarkerPath(jailDir))
	clearUFFDSessionMarker(jailDir)
	// A warm fork's snap/ goes with them (stop_discard_memory.go): this guest
	// never ran from it, and snap/ without a restore marker must only ever mean
	// an unmarked clone, whose stop stays disk-only.
	retireForkRestoreDir(jailDir)

	// reflink-clone the template rootfs (XFS reflink=1 makes this O(1)).
	// EXCEPTION: when rootfsPath already IS the per-sandbox overlay (in-place
	// cold boot — e.g. sandbox.resize_boot reboots an existing sandbox at a new
	// cpu/ram/disk), the overlay holds the USER'S data. cp'ing it onto itself
	// would truncate/wipe it. Skip the clone; the disk-grow + launchCH below
	// operate on the existing overlay. (Template path != overlay path for every
	// normal create, so this is a no-op for the create hot path.)
	// SPLIT, since 2026-08-14. `cp=` was one number covering both the wait for a
	// slot and the FICLONE, and reading it as work is what made the 03:00 burst
	// look like a filesystem doing 580x more work when it was doing the same work
	// behind a 580x longer queue.
	var msCp, msCpQueue, msCpWork int64
	reflinkMode := "skipped" // rootfsPath == overlayPath (in-place cold boot)
	if rootfsPath != overlayPath {
		reflinkMode = "shared"
		tCp := time.Now()
		// --reflink=ALWAYS first, then fall back. `auto` silently degrades to a
		// full byte copy when reflink is unavailable, with no error and no log —
		// so a 20 GiB template becomes a multi-minute read+write that looks
		// identical to a slow reflink.
		//
		// THE 767-SECOND CLAIM THAT USED TO SIT HERE IS WITHDRAWN. It said a
		// 767s cloneRootfs on 2026-08-09 was "the only path that explains it".
		// 2026-08-12 measurement contradicts that: all three data roots are XFS
		// reflink=1, `reflink REFUSED` has never fired since it began emitting
		// (2026-08-10), and a real warm fork's rootfs measures 354 of 401 extents
		// SHARED — a byte copy shares none. The max cp= actually in the journals
		// is 296,392ms, not 767s. Long clones here are CONTENTION, which the
		// gate below now bounds; the fallback stays for the reason in the next
		// paragraph, not for that one.
		//
		// The fallback is DELIBERATE, not defensive theatre: not every data root
		// is guaranteed reflink-capable (see feat/reflink-capability-provisioning),
		// and a spawn that works slowly must not become a spawn that fails. So we
		// keep the old behaviour exactly and only make the degradation LOUD.
		// Bound concurrent clones. MEASURED on prod 2026-08-10 by creating six
		// sandboxes at once and reading the per-op split: on the host that took
		// four of them, clone cost rose monotonically with concurrency —
		//
		//   cp=1612ms → 2971ms → 4253ms → 5218ms   (3.2x by the fourth)
		//
		// while hosts that took a single clone each came in at ~1650ms. So the
		// cost is driven by CONCURRENT I/O, not by the host and not by template
		// fragmentation (an extent-count model was proposed and falsified — see
		// the comment above the perf log line). Unbounded, this is what produced
		// cp=22499ms next to a running sandbox.backup, and the 782804ms clone
		// that cordoned two hosts for slow_boot and pushed them past the
		// heartbeat deadline into host_lost.
		//
		// 4, not buildGate's 2: a clone is ~1.6s where a build is minutes, so a
		// tighter cap would throttle ordinary spawn bursts for no reason. At 4
		// the worst in-flight clone is ~5s — slower than solo, still far inside
		// the 90s slow-boot cordon — and beyond that they queue at ~1.6s each
		// instead of degrading without limit.
		// Released via defer, NOT after the timer: the fallback below can return
		// on a failed copy, and a slot leaked on that path ratchets the cap down
		// until every spawn on this host blocks for ever — strictly worse than
		// having no gate at all.
		// FOREGROUND: a user is waiting on this clone. That classification is
		// what stops the stop-snapshot staging clone (background, same gate)
		// from ever holding all four slots — see cloneGate in buildio.go.
		// The clone and nothing after it: a boot can go on to wait minutes for a
		// GPU, and four of those would hold every clone on this host.
		if err := func() error {
			cloneGate.acquire(false)
			defer cloneGate.release(false)
			// UNDER cloneGate, not instead of it. cloneGate bounds the CLASS and
			// carries the fg/bg priority a spawn needs; reflinkGate bounds the one
			// XFS every clone on this host mutates. See buildio.go for why width
			// buys no throughput at all here.
			// A copy of this template already grown to this disk size, if the host
			// has one (template_pregrow.go); the grow below then has nothing to do.
			// A jail a stopped sandbox left keeps its old overlay, owned by the
			// per-VM CH user: clone into a new file, or the capability-less grow
			// below cannot open it (overlay_replace.go).
			if err := clearStaleOverlay(overlayPath); err != nil {
				return fmt.Errorf("clone rootfs: %w", err)
			}
			cloneSrc, releaseSrc := pregrownSource(rootfsPath, diskGb)
			if cloneSrc != rootfsPath {
				reflinkMode = "pregrown"
			}
			out, qMs, wMs, err := runReflink("spawn "+sandboxID, false, "cp", "--reflink=always", cloneSrc, overlayPath)
			releaseSrc()
			msCpQueue, msCpWork = qMs, wMs
			if errors.Is(err, errReflinkBusy) {
				// FAIL FAST rather than degrade to the byte copy. The reflink was
				// refused because the disk is SATURATED, and a full 20 GiB read+write
				// is the worst thing that could be added to a saturated disk. This is
				// the one caller that must tell the two failures apart: everywhere
				// else `--reflink=always` failing means the filesystem cannot reflink.
				return err
			}
			if err != nil {
				_ = os.Remove(overlayPath) // a partial dst would break the retry
				reflinkMode = "FULL-COPY"
				out2, q2, w2, err2 := runReflink("spawn-fallback "+sandboxID, false, "cp", "--reflink=auto", rootfsPath, overlayPath)
				msCpQueue, msCpWork = msCpQueue+q2, msCpWork+w2
				if err2 != nil {
					return fmt.Errorf("clone rootfs (reflink then copy): %w: %s", err2, out2)
				}
				srcSz := int64(0)
				if fi, e := os.Stat(rootfsPath); e == nil {
					srcSz = fi.Size()
				}
				log.Printf("[host-agent] WARN %s rootfs reflink REFUSED (%s) — fell back to a full %d MiB byte copy in %dms. "+
					"This is the slow path: spawn latency here scales with template SIZE, not metadata. "+
					"Check that %s is on a reflink-capable filesystem (XFS reflink=1).",
					sandboxID, strings.TrimSpace(string(out)), srcSz/(1024*1024),
					time.Since(tCp).Milliseconds(), dataRoot)
			}
			return nil
		}(); err != nil {
			return "", err
		}
		msCp = time.Since(tCp).Milliseconds()
	}
	// Grow the cloned rootfs to the requested disk_gb (your root
	// IS the disk you asked for — fixes the 240 MB-root surprise). Offline,
	// host-side, before boot: truncate the backing file up, then resize2fs to
	// fill it; the guest boots seeing a disk_gb root. Never shrinks (skip if
	// disk_gb <= the template size). resize2fs touches only fs metadata, so the
	// reflink CoW sharing of the template's data blocks is preserved. The
	// scheduler already reserves disk_gb in host accounting, so this makes that
	// reservation real instead of a no-op. Skipped for diskGb==0 (warm/restore).
	var msFsck, msResize int64
	grewTemplateClone := false // template_pregrow.go: scheduled below, after the journal
	if diskGb > 0 {
		if fi, serr := os.Stat(overlayPath); serr == nil && int64(diskGb)*1024*1024*1024 > fi.Size() {
			target := fmt.Sprintf("%dG", diskGb)
			if out, err := exec.Command("truncate", "-s", target, overlayPath).CombinedOutput(); err != nil {
				return "", fmt.Errorf("grow rootfs truncate %s: %w: %s", target, err, out)
			}
			// resize2fs is its OWN gate: it refuses a filesystem that needs
			// checking ("Please run 'e2fsck -f' first") and changes nothing. So
			// try the grow first and pay for a check only when it says to. The
			// image being grown is a fresh reflink clone of a template that was
			// never mounted read-write here, so the check virtually always found
			// nothing — and it is not free: 26 ms on a 1 GiB template, 41 ms on
			// the US stack's default, on EVERY create that grows (measured
			// 2026-09-17, 3 rounds each: 45 ms with the check, 19 ms without).
			//
			// TIMED SEPARATELY, because fsck cost scales with INODE count, not
			// bytes: on an image with a large node_modules a fallback check can
			// dominate a stage that reads as "clone".
			tR := time.Now()
			// guestfs_jail.go: on a cold boot of a kept or restored rootfs
			// this image is the guest's, metadata and all.
			out, err := guestFS(overlayPath, "resize2fs", overlayPath).combinedOutput()
			msResize = time.Since(tR).Milliseconds()
			if err != nil {
				// Only now: check, then grow again. A second failure is real.
				tF := time.Now()
				fsckOut, fsckErr := guestFS(overlayPath, "e2fsck", "-fy", overlayPath).combinedOutput()
				msFsck = time.Since(tF).Milliseconds()
				// e2fsck exits non-zero when it CORRECTED something (1) or wants a
				// reboot (2) — on a fresh clone of a template that is a finding
				// about the template, so say so with what it printed.
				log.Printf("[host-agent] %s resize2fs asked for a check (%s) — e2fsck %dms corrected=%v: %s",
					sandboxID, strings.TrimSpace(lastLine(string(out))), msFsck, fsckErr != nil,
					strings.TrimSpace(lastLine(string(fsckOut))))
				tR2 := time.Now()
				if out2, err2 := guestFS(overlayPath, "resize2fs", overlayPath).combinedOutput(); err2 != nil {
					return "", fmt.Errorf("grow rootfs resize2fs %s: %w: %s", target, err2, out2)
				}
				msResize += time.Since(tR2).Milliseconds()
			}
			log.Printf("[host-agent] %s rootfs grown to %s (e2fsck=%dms resize2fs=%dms)", sandboxID, target, msFsck, msResize)
			grewTemplateClone = rootfsPath != overlayPath
		}
	}
	if ensureRootfsJournal(sandboxID, overlayPath) && rootfsPath != overlayPath { // rootfs_journal.go
		scheduleTemplateJournal(rootfsPath) // template_journal.go: the next clone of it inherits the journal
	}
	if grewTemplateClone {
		// After the journal, on purpose: the variant waits for that swap
		// rather than being grown from the file it is about to replace.
		schedulePregrow(rootfsPath, diskGb) // template_pregrow.go: the next create at this size skips the grow
	}
	// User env and, for a transform policy, the per-sandbox CA trust: written
	// into a template clone offline, staged for vsock delivery on a volume
	// root, which must never hold them (bootenv.go).
	tEnv := time.Now()
	if err := prepareBootEnv(sandboxID, overlayPath, jailDir, rootVol, egress); err != nil {
		return "", err
	}
	// ONE NUMBER FOR NINE OPERATIONS is why this stage resisted diagnosis for two
	// days. tSV spans MkdirAll, two socket unlinks, the cp, truncate, e2fsck,
	// resize2fs and two debugfs writes — so a 37,912 ms sample said nothing about
	// which of them was slow. Three separate mechanisms were proposed and refuted
	// on 2026-08-09 purely because nobody could see inside this number; the
	// per-extent cost model that survived longest is falsified by its own data
	// (20,560 ms and 37,912 ms at effectively identical extent counts).
	//
	// Keep cloneRootfs= as the headline so existing greps and dashboards still
	// work; add the split beside it. Zero behaviour change.
	msEnv := time.Since(tEnv).Milliseconds()
	msTotal := time.Since(tSV).Milliseconds()
	msOther := msTotal - msCp - msFsck - msResize - msEnv
	log.Printf("[perf] %s cloneRootfs=%dms (cp=%dms [queue=%dms work=%dms] e2fsck=%dms resize2fs=%dms env+ca=%dms other=%dms reflink=%s)",
		sandboxID, msTotal, msCp, msCpQueue, msCpWork, msFsck, msResize, msEnv, msOther, reflinkMode)
	// A create's volume devices, opened beside the clone (vol_bootasync.go):
	// the disk list below needs them. Nothing past this point is set up yet.
	if err := volAwaitBootPrepare(sandboxID); err != nil {
		return "", fmt.Errorf("sandbox.create: %w", err)
	}
	tClone := time.Now()

	// Network: allocate IP + create TAP attached to pt-br0
	ipOct, ip, mac := ipIdx, "", ""
	if ipIdx >= 0 {
		ip, mac = encodeIP(ipIdx), guestMAC(ipIdx)
	} else {
		var err error
		if ipOct, ip, mac, err = allocIP(); err != nil {
			return "", err
		}
	}
	freeIP := func() {
		if ipIdx < 0 {
			releaseIP(ipOct)
		}
	}
	// Full cid, NOT vsockCid&0xffff. The 16-bit mask lost uniqueness: cids are
	// unique per host on the full [100,1000100) range, but two boxes whose cids
	// are congruent mod 65536 masked to the SAME tap name — and setupTAP's
	// `ip link del` then deleted the colliding box's LIVE tap (→ CH net `tx: EIO`
	// → NEEDS_RESET, seen under concurrent boots / bulk recovery). The full cid is
	// ≤7 digits so "pt-tap-1000099" = 14 chars ≤ 15 (IFNAMSIZ). Safe across the
	// change: loadAndResume reads the STORED meta.Tap and entryFromDisk reads the
	// live CH config's tap, so already-running boxes keep their old masked names.
	tapName := fmt.Sprintf("pt-tap-%d", vsockCid)
	// The TAP and the create-time network policy, both BEFORE cloud-hypervisor is
	// launched, set up side by side (prepareTapNetwork). The policy before the
	// launch is the whole point: a policy installed once the guest is running has
	// already lost, because the guest had unfiltered egress for the width of its
	// own boot. A sandbox created with `allowInternetAccess:false` must never have
	// had a route out.
	//
	// Fail the START, don't downgrade to open: a caller who asked for a locked
	// sandbox and got an open one is strictly worse off than one who got an
	// error.
	if linkErr, policyErr := prepareTapNetwork(sandboxID, tapName, mac, ip, egress, false); linkErr != nil || policyErr != nil {
		freeIP()
		if linkErr != nil {
			return "", fmt.Errorf("setupTAP: %w", linkErr)
		}
		return "", fmt.Errorf("apply create-time network policy: %w", policyErr)
	}
	// setupTAP= includes the network policy since prepareTapNetwork (2026-10-31).
	tSetup := time.Now()
	// Egress meter: a fresh counter for this lifecycle, before CH launches.
	// netlocks= is the order the bridge staging (in setupTAP=) and this bind
	// (meter=) ran under (netlocks_create_first.go).
	netLocksAt := netLocksLabel()
	meterBindTap(sandboxID, tapName, ip)
	log.Printf("[perf] %s setupTAP=%dms meter=%dms netlocks=%s", sandboxID, tSetup.Sub(tClone).Milliseconds(),
		time.Since(tSetup).Milliseconds(), netLocksAt)
	rcRelayEnsure(sandboxID, ip)
	// Pin this sandbox's storage credential to the address it just got. Minted
	// unbound at sandbox.create because allocIP had not run yet; closed HERE,
	// before cloud-hypervisor launches, so the unbound window never overlaps a
	// running guest. A no-op for every sandbox that has no cell identity, which
	// is all of them today.
	bindCellS3IdentityIP(sandboxID, ip)
	tTap := time.Now()

	// Network config passed via custom kernel cmdline tokens — pt-init parses these.
	netCmdline := fmt.Sprintf("pt_ip=%s pt_gw=%s pt_mask=%d", ip, hostGwIP, netmaskBits)
	// Guest IPv6 (guestip6.go): empty when the host has none or the sandbox has
	// a restrictive egress policy.
	netCmdline += guestIP6Cmdline(ip, egressRefusesIP6(egress))
	// The guest kernel's SRSO mode, when the control plane asked for this
	// sandbox's boot and this host has the microcode (guest_srso.go).
	netCmdline += guestSRSOArgFor(sandboxID)

	// User env is injected via overlay file (above, just after rootfs clone),
	// or over vsock for a volume root (bootenv.go), NOT via kernel cmdline —
	// see writeEnvIntoOverlay. No env-related cmdline token needed here.

	args := []string{
		"--api-socket", apiSock,
		"--kernel", kernelPath,
	}
	// PT_PLATFORM_AGENT: boot through the host's agent, not the template's
	// (platform_boot.go).
	args = append(args, platformBootArgs()...)
	// Disks: CH takes ONE --disk flag with multiple space-separated specs.
	// CH maps them to vda, vdb, vdc, ... in order.
	//
	// num_queues: CH defaults virtio-blk to ONE queue, so every block request
	// from every vCPU serialised through a single virtqueue and a single host
	// thread. Measured on prod (2026-07-25): a 6-vCPU kortix guest had exactly
	// one queue (`/sys/block/vda/mq` = 1) while its workload — opencode start,
	// node_modules, git objects — is thousands of concurrent small reads. Cold
	// reads cost 3.8× warm (783ms vs 205ms for 2176 files), and that penalty is
	// paid on EVERY boot because each project's 13.6 GB image is far too big to
	// stay in host page cache. One queue per vCPU (CH's own recommendation, and
	// what Firecracker/QEMU do by default) lets those reads overlap.
	// queue_size 256 (CH default 128) keeps more requests in flight per queue.
	//
	// Restore is unaffected: CH rebuilds devices from the SNAPSHOT's config on
	// --restore (see rewriteSnapConfigForRestore), so already-stopped sandboxes
	// resume with the queue count they were snapshotted with. Only fresh boots
	// pick this up.
	blkQueues := cpu
	if blkQueues < 1 {
		blkQueues = 1
	}
	if blkQueues > 8 {
		blkQueues = 8 // past ~8 the per-queue host threads cost more than they win
	}
	var diskArgs []string
	if rootVol {
		diskArgs = []string{volDiskSpec(rootDev, blkQueues)}
	} else {
		// direct=on when flags.root_disk_direct is on and the file allows it
		// (root_disk_direct.go); otherwise the historical buffered spec.
		diskArgs = []string{rootDiskSpec(overlayPath, blkQueues)}
		if strings.HasSuffix(diskArgs[0], ",direct=on") {
			log.Printf("[host-agent] %s root disk: direct I/O (flags.root_disk_direct)", sandboxID)
		}
	}
	// Volume disks follow the rootfs (and the guest finds them by serial, not
	// by vd letter). Only a cold boot that opened them carries any.
	diskArgs = append(diskArgs, volDiskSpecs(sandboxID, blkQueues)...)
	// The scratch disk (scratch_disk.go), when this host holds one for it:
	// after the volume disks, never vda; the guest finds it by serial.
	if spec := scratchDiskSpec(sandboxID, blkQueues); spec != "" {
		diskArgs = append(diskArgs, spec)
	}
	diskArgs = append(diskArgs, buildDiskSpecs(sandboxID, blkQueues)...) // build_vm_disks.go: a build VM's, else none
	// Per-sandbox speed limits (vm_ratelimit.go, PT_VM_*): on the guest disks
	// above and the NIC below, never on the module disk or the vsock. All off
	// leaves every spec exactly as built. The sandbox's org may have its own
	// disk numbers and NIC cap in place of the host's (vm_disklimits.go).
	rateLimits := vmRateLimitsFor(sandboxID)
	if rateLimits.enabled() {
		log.Printf("[host-agent] %s boot with rate limits (net each way, disk each): %s", sandboxID, rateLimits)
	}
	diskArgs = withDiskRateLimits(diskArgs, rateLimits)
	if spec := guestKmodDiskSpec(); spec != "" {
		diskArgs = append(diskArgs, spec) // guestkmod_disk.go
	}
	args = append(args, "--disk")
	args = append(args, diskArgs...)
	// Serial console. Default is "null" (a DRAINING sink), NOT "off". The guest
	// cmdline carries `console=ttyS0`; with `--serial off` CH still exposes the
	// 8250 UART but nothing drains its TX FIFO, so on some host/CPU combos the
	// guest's printk/console writes BLOCK once the FIFO fills — the kernel or
	// pt-init hangs early, invm-agent never starts, and EVERY spawn dies "not
	// ready after 30s" (the 2026-06-18 AMS-2 ghost: it only "worked" while
	// PT_SERIAL_LOG=1 routed the console to a file that drained it). "null"
	// discards with no file cost and no block. PT_SERIAL_LOG=1 still tees the
	// console to <jail>/console.log for debugging (~30 KB/sandbox).
	serialArg := "null"
	if os.Getenv("PT_SERIAL_LOG") == "1" {
		serialArg = "file=" + filepath.Join(jailDir, "console.log")
	}
	// Live-resize headroom for this cold boot, or nil (live_resize.go).
	liveBoot := liveResizeBootFor(sandboxID, gpus, bootCPU, ramMb, rootVol)
	if liveBoot != nil {
		log.Printf("[host-agent] %s boot with live-resize headroom: max %d vCPU, %d..%d MB (%d MB plugged at boot)",
			sandboxID, liveBoot.MaxCPU, liveBoot.BootRamMb, liveBoot.maxRamMb(), liveBoot.PluggedMb)
	}
	args = append(args,
		// clocksource=kvm-clock: force the guest onto the paravirt clock instead
		// of raw TSC. Guest kernel 6.8 otherwise picks `tsc` (CH advertises
		// invariant/nonstop TSC), which makes a VM un-migratable across hosts with
		// different TSC frequencies — wall-clock would run fast/slow by the freq
		// ratio after restore. kvm-clock is re-based by KVM to the destination
		// host's frequency on resume, so time stays correct across a cross-TSC
		// migration. Pairs with the CH set_tsc_khz-EINVAL-nonfatal patch
		// (infra/ch/patches/0002): the patch lets the resume happen, this keeps it
		// correct. Cost is negligible (kvm-clock is a vDSO read like TSC).
		// panic=-1 (guestPanicArg): a guest whose rootfs is corrupt (user deleted
		// /bin, /sbin/pt-init, or the dynamic loader) kernel-panics the moment
		// the kernel execs init. The kernel default panic=0 then busy-WAITS the
		// panicked vCPU without ever issuing HLT, so KVM never yields the physical
		// core — CH stays alive and pins one host CPU at 100% forever (observed
		// live). panic=-1 reboots instead; a corrupt rootfs reboot-loops (bounded
		// by the boot-watchdog below) and a rare recoverable panic self-heals.
		// Behaviour-only — does NOT change MMIO/PCI layout, so the snapshot-restore
		// determinism guaranteed by max_phys_bits/clocksource is untouched.
		// guestSysctlArgs: the kernel limits a normal VM has (guest_baseline.go),
		// behaviour-only as well.
		// quiet loglevel=1: the guest formats every printk and writes it to the
		// 8250 UART. Measured on prod (2026-07-25), boot stalls 146ms at the line
		// right after `printk: legacy console [ttyS0] enabled` and keeps paying
		// per-message cost for the rest of the ~1.19s kernel boot. The console
		// DEVICE stays (console=ttyS0 + `--serial null`) — dropping it is what
		// wedged the 2026-06-18 AMS-2 boots — this only stops shouting into it.
		// PT_SERIAL_LOG=1 (the debug path that tees the console to a file) keeps
		// full verbosity, so nothing is lost when you actually want the log.
		// no-kvmapf (guestAsyncPFArg): see guestKernelCmdline.
		// liveResizeCmdline: memory hotplug onlining, only on a boot that has
		// a virtio-mem region (live_resize.go).
		"--cmdline", guestKernelCmdline(netCmdline, rateLimits)+liveResizeCmdline(liveBoot),
		// max_phys_bits=39: pin the guest physical-address width to a fleet-wide
		// floor so the PCI/MMIO layout is IDENTICAL on every host and a snapshot
		// restores anywhere. Hosts differ (E5-2620v3=46, EPYC 7232P=43,
		// E3-1231v3=39) and CH otherwise bakes the SOURCE host's width into the
		// snapshot — restoring a 46-bit layout on the 39-bit waw-3 dies with
		// DeviceManager(AllocateBars(IoAllocationFailed)). 39 is the current
		// minimum; 2^39=512GiB of guest-phys is far more than any sandbox needs.
		// This is the address-space half of "EVC" (the TSC half is the CH
		// set_tsc_khz patch + kvm-clock). Pin BELOW a host's native width is
		// always safe; new hosts must have >=39 phys bits (every modern x86 does).
		// A VM with GPUs has no snapshot and is not pinned (gpuCPUsArg).
		//
		// chCPUsArg/chMemoryArg add max= and a virtio-mem region when this boot
		// gets live-resize headroom (live_resize.go, PT_LIVE_RESIZE); otherwise
		// they are byte-for-byte the historical flags.
		"--cpus", gpuCPUsArg(chCPUsArg(bootCPU, liveBoot), gpus),
		// shared=on required for snapshot/restore. mergeable=on (KSM) was
		// silently accepted in v51 but v52 rejects with InvalidSharedMemoryWithMergeable.
		"--memory", chMemoryArg(ramMb, liveBoot),
		"--net", chNetSpec(tapName, mac, rateLimits),
		"--serial", serialArg, "--console", "off",
		"--seccomp", "true",
	)
	// Free page reporting (live_resize.go freePageReportingArgs): a balloon
	// that never inflates, through which the guest hands pages it has freed
	// back to the host. Off unless PT_GUEST_FREE_PAGE_REPORTING is on, and
	// only for a boot that never becomes a memory snapshot.
	args = append(args, freePageReportingArgs(sandboxID, gpus, rootVol)...)
	// Vsock for the control RPC. The host-side unix socket sits next to the
	// CH api.sock; the control plane dials it and speaks the CONNECT <port>\n
	// handshake to reach the in-VM agent on vsock port 18047. This replaces
	// TCP 0.0.0.0:18047 — the agent is no longer reachable from anything on
	// the L2 bridge (`/exec` / `/files` / `/run-code` previously could be
	// hit by anything on pt-br0).
	vsockSock := filepath.Join(jailDir, "vsock.sock")
	args = append(args, "--vsock", fmt.Sprintf("cid=%d,socket=%s", vsockCid, vsockSock))

	var gpuClaim uint64
	if gpus > 0 {
		claim, assigned, err := claimGPUs(sandboxID, gpus) // gpu.go
		if err != nil {
			teardownTAP(tapName)
			freeIP()
			return "", err
		}
		gpuClaim = claim
		args = append(args, gpuDeviceArgs(assigned)...)
	}
	var cmd *exec.Cmd
	var err error
	if pre != nil {
		cmd, err = pre.release(args)
	}
	if pre == nil || errors.Is(err, errPrelaunchArgs) {
		cmd, err = startCH(sandboxID, cpu, ramMb, args, chLog)
	}
	if err != nil {
		// The vmEntry isn't tracked until below, so watchCHExit() won't run to
		// reap these — release everything startVM acquired above.
		releaseGPUs(gpuClaim)
		teardownTAP(tapName)
		freeIP()
		return "", fmt.Errorf("ch start: %w", err)
	}
	if gpuClaim != 0 {
		gpusLaunched(gpuClaim)
	}
	log.Printf("[perf] %s chStart=%dms", sandboxID, time.Since(tTap).Milliseconds())

	// Open the vsock unix socket to the platinum group so a control plane on
	// this box (running as a different uid than CH) can dial it. CH binds
	// with rwx-by-owner only; without this the control plane gets EACCES.
	// Snapshot restores re-bind it, so those paths call openVsockSock too.
	go func(sock string) {
		for tries := 0; tries < 100; tries++ {
			if _, err := os.Stat(sock); err == nil {
				openVsockSock(sock)
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}(vsockSock)

	epoch := bootEpochCounter.Add(1)
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{
		cmd:     cmd,
		jailDir: jailDir, apiSock: apiSock,
		vsockCid: vsockCid, tapName: tapName, ip: ip, mac: mac,
		cpu: cpu, ramMb: ramMb, epoch: epoch,
		liveRange: liveResizeRangeOfBoot(bootCPU, ramMb, liveBoot),
		gpus:      gpus, gpuClaim: gpuClaim,
	}
	vmsMu.Unlock()
	wakePeerReconcileIfMember(sandboxID)
	// Coalesced and non-blocking. For an ordinary sandbox secretSweep returns
	// an empty set and makes no CP call; for a placeholder policy this starts
	// the first sealed lease while the guest is booting instead of up to 15 s
	// after it is already usable.
	wakeSecretLeaseReconcile()

	// Watch for CH death (kill -9, panic, OOM) and publish failed-start so the
	// control plane releases capacity + the user sees the truth on /sandboxes/:id.
	go watchCHExit(sandboxID, cmd, epoch)

	// Boot-readiness watchdog: a corrupt-rootfs guest kernel-panics at init and
	// pins a vCPU forever WITHOUT CH ever exiting — so watchCHExit (which blocks
	// on cmd.Wait) never fires and the sandbox sits at state=running, unreaped,
	// burning a core. The create handler already kills a dead-on-arrival guest
	// synchronously (waitForGuestReady → stopVM); this watchdog is the
	// belt-and-braces for the resize/start/resume paths that bypass that gate,
	// and it attaches here at startVM where every boot path converges. Carries
	// `epoch` so a stale watchdog can't reap a later VM that reused the slot.
	go bootWatchdog(sandboxID, epoch, bootGrace(gpus, ramMb))

	log.Printf("[host-agent] sandbox %s started (pid=%d cid=%d ip=%s tap=%s)",
		sandboxID, cmd.Process.Pid, vsockCid, ip, tapName)
	return ip, nil
}

// sweepOrphanCH kills any cloud-hypervisor process whose vmdir isn't tracked in vms[].
// Prevents leaked CH processes (from previous unclean shutdowns) from OOMing the host.
// Called at startup, after recoverRunningVMs has populated vms[].
// sweepOrphanCH + sweepOrphanTaps moved to reaper.go

// watchCHExit blocks on cmd.Wait() and notifies the control plane when CH exits
// unexpectedly. If the vm has been intentionally removed from `vms` (normal stop /
// delete path), we skip the notification — the deliberate cleanup already handled state.
//
// On unexpected death we MUST also free the per-VM resources that the stopVM /
// stopVMKeepDisk paths would normally release: the TAP device, the IP slot,
// and any VFIO GPUs. Before this code released only the in-memory vms[] entry;
// the actual TAP got swept by sweepOrphanTaps within 5 min, but the IP slot
// (usedIPs map) and the GPU assignments leaked until host-agent restart.
func watchCHExit(sandboxID string, cmd *exec.Cmd, epoch uint64) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Wait()
	releaseDeadVM(sandboxID, fmt.Sprintf("pid=%d %s", cmd.Process.Pid, chExitDesc(cmd)), chExitClean(cmd), epoch)
}

// watchCHByPid watches a RE-ADOPTED CH — one recovered from disk after a
// host-agent restart, which is NOT a child of this process, so cmd.Wait() can't
// be used. Poll the PID; on death, release its resources (FMEA G8, 2026-06-14):
// without this, a recovered CH that later dies leaks its TAP/IP/GPU until the
// 5-min orphan sweep — the leak most likely to bite DURING the rolling updates
// this subsystem exists to serve. PID reuse in a 5s window is rare and the
// orphan sweep remains the ultimate backstop.
func watchCHByPid(sandboxID string, pid int, epoch uint64) {
	if pid <= 0 {
		return
	}
	for {
		time.Sleep(5 * time.Second)
		if syscall.Kill(pid, 0) != nil { // ESRCH (gone) or EPERM — treat as gone
			// Not our child, so there is no wait status; ch.log is still the
			// fd this VMM was launched with, so the tail is still there.
			releaseDeadVM(sandboxID, fmt.Sprintf("recovered pid=%d exit status unknown", pid), false, epoch)
			return
		}
		vmsMu.Lock()
		v, tracked := vms[sandboxID]
		stale := tracked && v != nil && v.epoch != epoch
		vmsMu.Unlock()
		if !tracked || stale {
			return // deliberate stop/delete, or this boot was replaced by a newer one
		}
	}
}

// findCHPidForSock returns the cloud-hypervisor PID serving the given api.sock,
// or 0. Used to attach a death-watcher to a recovered VM (entryFromDisk rebuilds
// the entry from ch-remote, not from a child Cmd, so there's no PID otherwise).
//
// The scan itself lives in scanCHProcs (recovery_pending.go), which also tells
// callers apart "no such process" from "could not read /proc". Callers that
// must not mistake the second for the first use chPidForSock directly.
func findCHPidForSock(apiSock string) int {
	pid, _ := chPidForSock(apiSock)
	return pid
}

// verifyArchiveReadable streams the archive through tar's lister. It reads the
// tar structure end to end, so a truncated member or a missing end-of-archive
// marker fails here rather than on a customer's restore months later.
//
// Nothing is extracted and nothing is buffered: `tar -t` discards names to
// /dev/null, so cost is one decompress pass at idle priority.
func verifyArchiveReadable(archPath string) error {
	cmd := exec.Command("nice", "-n", "19", "ionice", "-c", "3",
		"sh", "-c", "zstd -dc -- \"$1\" | tar -tf - > /dev/null", "sh", archPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

// stageBackupTarball packs a paused sandbox's staged rootfs copy + meta.json into
// bkPath and proves the result is readable before the caller ships it.
//
// Backup compression must NEVER starve co-resident serving VMs. Run under nice +
// idle ionice and cap zstd to 2 threads — was `zstd -T0` (all cores, ~600% CPU)
// which, with hourly full-rootfs backups on a busy single host, CPU-starved live
// sessions and made spawns/exec feel "stuck" (incident RC-4).
//
// The verify is the same one sandbox.archive pays, for the same reason. A backup
// exists for exactly one moment: the host it was taken from is gone and this
// tarball is the only remaining copy of the rootfs. tar's exit code covers the
// write and `zstd -t` only covers the COMPRESSED FRAME, so a short tar compressed
// faithfully passes both and surfaces as
//
//	tar: Unexpected EOF in archive
//
// during the failover restore that was supposed to save the sandbox (that is how
// a Kortix sandbox was lost on 2026-07-27, on the archive path). Reporting a
// backup complete without reading the tar structure back is a promise we have not
// checked, and the check costs ~one decompress pass at idle priority.
// freezeHoldMs bounds how long a backup may hold the guest's root filesystem
// frozen. Writes block for that long in the worst case, so it is a customer-
// visible cost and is chosen against measured clone times rather than picked.
//
// MEASURED on ams-1 2026-08-20: the four backups of the sandbox that produced
// the damaged image cloned in 381 / 360 / 351 / 326 ms — two orders of magnitude
// under this. The tail is what sets it: reflink is O(extents) and this fleet has
// logged 345,753 ms on a fragmented rootfs, so no deadline can cover every copy
// and one that tried would be the VM pause #596 deleted. 15 s covers the normal
// case with ~40x headroom and bounds the pathological one at something a guest
// survives; past it the copy finishes unfrozen and says so.
//
// Not an env knob: it is a property of how long a guest may be stopped from
// writing, which is not a per-host decision.
const freezeHoldMs = 15000

func stageBackupTarball(bkDir, bkPath, rootfsName, metaName string) error {
	out, err := exec.Command("nice", "-n", "19", "ionice", "-c", "3",
		"tar", "-I", "zstd -T2", "-cf", bkPath,
		"-C", bkDir, rootfsName, metaName).CombinedOutput()
	if err != nil {
		return fmt.Errorf("backup tar: %v: %s", err, string(out))
	}
	if verr := verifyArchiveReadable(bkPath); verr != nil {
		return fmt.Errorf("backup verify: %v", verr)
	}
	return nil
}

// archiveExistence answers "does object storage already hold this sandbox's
// archive?" — with "could not determine" kept SEPARATE from "no", because the
// control plane treats a no as data loss.
type archiveExistence int

const (
	archivePresent archiveExistence = iota // a non-empty object is there
	archiveAbsent                          // storage answered, and holds nothing
	archiveUnknown                         // the HEAD never got an answer
)

// classifyArchiveStat maps an s3.Client.Stat result onto that. Stat folds a
// 404/NoSuchKey into (exists=false, err=nil), so a nil error IS a real answer;
// every other error (timeout, 5xx, throttle, DNS, connection reset) leaves the
// question open and must not be reported as absence.
func classifyArchiveStat(size int64, exists bool, err error) archiveExistence {
	if err != nil {
		return archiveUnknown
	}
	if exists && size > 0 {
		return archivePresent
	}
	// A zero-byte object is not an archive: nothing can be restored from it, so
	// it counts as nothing being there.
	return archiveAbsent
}

// dataLostMarker is the phrase reconcileStuckArchive matches (ILIKE '%cannot
// stat%') to decide an archive failure means the sandbox's files are gone, and
// to then terminalize the row with deleted_at. That makes the substring a
// destructive control signal, so a RETRYABLE error must never carry it — and an
// error text we forward from object storage is not ours to guarantee.
var dataLostMarker = regexp.MustCompile(`(?i)cannot\s+stat`)

// scrubDataLostMarker renders err for an error message the CP pattern-matches,
// defusing the phrase without hiding what happened.
func scrubDataLostMarker(err error) string {
	if err == nil {
		return ""
	}
	return dataLostMarker.ReplaceAllString(strings.TrimSpace(err.Error()), "could-not-stat")
}

// releaseDeadVM — shared cleanup when a CH dies unexpectedly (child OR recovered).
// Idempotent: only the first caller that finds the entry still tracked acts.
func releaseDeadVM(sandboxID, who string, clean bool, epoch uint64) {
	// Its CH exited: a per-VM uid's jail is root's again, and the uid goes back
	// once nothing runs as it (ch_pervm_uid.go).
	chUIDJailReleased(sandboxID)
	chUIDKick()
	vmsMu.Lock()
	v, stillTracked := vms[sandboxID]
	// The vms map is keyed by sandbox id, which a stop→start reuses for a BRAND
	// NEW VM. Without this check a watcher whose own CH was killed by a
	// deliberate stop would wake, find the sandbox "still tracked" — the
	// REPLACEMENT — and tear it down as if it had crashed.
	//
	// Prod 2026-07-30, sbx_01KYKQF4NX4PJ614APG6ZGDEYP on node-1:
	//   12:21:36  sandbox.stop            → paused, ip released
	//   12:21:39  sandbox.start           → resume: ch-spawned, ch-resumed
	//   12:21:39  CH died unexpectedly (recovered pid=682696) → failed-start
	//   12:21:40  resumed from stop-snap in 826ms      ← the NEW VM was fine
	// The release dropped the healthy replacement out of ownedSandboxes, so 60s
	// later the control plane's phantom reaper marked a running customer box
	// failed-start. Same guard the boot-watchdog uses.
	if stillTracked && v != nil && v.epoch != epoch {
		vmsMu.Unlock()
		return
	}
	if stillTracked {
		untrackVM(sandboxID)
	}
	vmsMu.Unlock()
	if !stillTracked {
		return
	} // intentional stop/delete already cleaned up
	// A cold-boot retry is still owned by its create handler. It will publish the
	// authoritative final result after its remaining attempts, so this child
	// exit is not yet a terminal failed-start alert.
	retrying := isBootRetrying(sandboxID)
	// A warm-capture builder (snapshot_warm.go) is no sandbox of the control
	// plane's: nothing to publish and nothing to page. Its TAP and address go
	// back as below; its capture fails and removes its jail. The same for a build
	// VM (build_vm.go) and its build.
	if isWarmBuilder(sandboxID) || isBuildVM(sandboxID) {
		if isBuildVM(sandboxID) {
			log.Printf("[build-vm] %s: CH died (%s); its build fails", sandboxID, who)
		} else {
			log.Printf("[snapshot-warm] builder %s: CH died (%s); its capture fails", sandboxID, who)
		}
		if v != nil {
			if v.tapName != "" {
				teardownTAPBehindStarts(v.tapName)
			}
			if idx, ok := ipIndexOf(v.ip); ok {
				releaseIP(idx)
			}
		}
		return
	}
	// A clean exit status 0 is a guest-initiated shutdown (poweroff via sysrq o
	// or ACPI), not a crash: still release resources and publish failed-start,
	// but do not page. Abnormal exits keep the alert.
	if clean {
		log.Printf("[host-agent] CH for %s exited cleanly (%s) — guest-initiated shutdown; publishing failed-start + releasing resources", sandboxID, who)
	} else {
		// The VMM's last words (a panic message before an abort) are in ch.log,
		// and the stop/delete that follows removes the jail. Read them now.
		tail := "(no ch.log output)"
		if v != nil {
			if t := chLogTail(v.jailDir, chLogTailBytes); t != "" {
				tail = t
			}
		}
		log.Printf("[host-agent] CH for %s died unexpectedly (%s) → publishing failed-start + releasing resources; ch.log tail: %s", sandboxID, who, tail)
		if !retrying {
			// Surface terminal failures to Better Stack — NOT journal-only. Individual
			// deaths are rare in steady state, so the rate alerts.
			captureErr(fmt.Errorf("cloud-hypervisor died unexpectedly for %s (%s) — failed-start; ch.log tail: %s", sandboxID, who, tail),
				"ch-died", map[string]string{"host": hostID, "sandbox": sandboxID})
		}
	}

	// Mirror stopVM's cleanup so TAP, IP slot, and GPUs return to the pool
	// even though this wasn't a deliberate stop.
	if v != nil {
		if v.tapName != "" {
			teardownTAPBehindStarts(v.tapName)
		}
		if v.ip != "" {
			var hi, lo int
			if n, _ := fmt.Sscanf(v.ip, "10.42.%d.%d", &hi, &lo); n == 2 {
				releaseIP((hi << 8) | lo)
			}
		}
	}
	// The address just went back to the pool, so a cell's storage identity
	// (bound to it) goes too, as teardownVM's does: the next guest given the
	// address must not inherit it. Not during a cold-boot retry, which re-binds
	// the same identity to its next address; a later start or recreate mints it
	// again (prepareCellStorage). 2026-11-18 review.
	if !retrying {
		releaseCellS3Identity(sandboxID)
	}

	// If a cold-boot retry is mid-flight for this sandbox, DON'T publish
	// failed-start — the create handler still has a relaunch attempt and will
	// publish the authoritative final state (running on success, failed-start if
	// every attempt stalls). Publishing here would race that update and could
	// flip a sandbox the retry just recovered to failed-start on the CP. Resource
	// cleanup above already ran; only the state publish is suppressed.
	if retrying {
		log.Printf("[host-agent] %s CH death during boot-retry — suppressing failed-start publish (handler will finalize)", sandboxID)
		return
	}

	// Its volumes outlive the VM: commit what each device holds
	// (crash-consistent, the journal replayed) and close it before the
	// failed-start lands. Left open, a mount kept trying to freeze a guest
	// that is gone (and then the next boot's guest, which has no such disk)
	// for good, its last writes never landed, and a cold boot of the same
	// sandbox opened a second generation next to it. A root disk is booted
	// whole by the next start, on any host.
	if len(volSandboxMounts(sandboxID)) > 0 {
		volFinalCommitAndClose(sandboxID, false, false)
	}

	// Best-effort capacity release via commands/complete. No commandId to
	// attribute, so use a synthetic one. The CP releases capacity when
	// sandboxStateUpdate.state == 'failed-start'.
	body := map[string]any{
		"commandId":    fmt.Sprintf("synthetic-death-%s", sandboxID),
		"status":       "failed",
		"errorMessage": "CH process exited unexpectedly",
		"sandboxStateUpdate": map[string]any{
			"sandboxId":    sandboxID,
			"state":        "failed-start",
			"errorMessage": "host-agent: CH process exited",
		},
	}
	// Keep the event message stable for grouping. Carry only the wait status,
	// not ch.log (which can include guest-controlled text), to the CP event.
	// cleanExit rides even with the evidence flag off so the CP records a clean
	// shutdown at warn (non-paging) instead of the old error.
	result := map[string]any{}
	if clean {
		result["cleanExit"] = true
	}
	if chExitEvidence.Load() && who != "" {
		result["chExit"] = who
	}
	if len(result) > 0 {
		body["result"] = result
	}
	_ = postJSON(fmt.Sprintf("/internal/hosts/%s/commands/complete", hostID), body, nil)
}

// createVolume allocates a sparse ext4 file at /var/platinum/data/volumes/<id>.ext4.
// Returns its full path.

func str(v any) string { s, _ := v.(string); return s }
func asStringSlice(v any) []string {
	out := []string{}
	if arr, ok := v.([]any); ok {
		for _, x := range arr {
			if s, ok := x.(string); ok {
				out = append(out, s)
			}
		}
	}
	return out
}
func shellArgs(args []string) string {
	out := ""
	for i, a := range args {
		if i > 0 {
			out += " "
		}
		out += "'" + strings.ReplaceAll(a, "'", "'\\''") + "'"
	}
	return out
}
func jsonStr(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// recoverRunningVMs scans /var/platinum/data/vms/* for CH processes that survived
// a host-agent restart. For each one with a live api.sock that responds to
// `ch-remote info`, it reconstructs the in-memory vmEntry so subsequent ops
// (stop, exec via direct TCP fallback, file ops) keep working.
// entryFromDisk reconstructs a vmEntry by querying ch-remote against the live
// api.sock under <dataRoot>/vms/<sandboxID>/. Used by both recovery paths:
// the boot-time scan (recoverRunningVMs) and the on-demand fallback when a
// handler hits a sandbox missing from the in-memory vms map after a
// host-agent restart (recoverOneFromDisk).
//
// IP comes back from the MAC's last two octets — allocIP encodes the IP as
// 02:42:00:00:HI:LO so we can round-trip without separate persistence.
// cmd is left nil — we can't recover the os/exec.Cmd handle across restarts,
// but normal ops (stop, exec, file bridge) don't need it.
func entryFromDisk(sandboxID string) (*vmEntry, error) {
	return entryFromDiskT(sandboxID, 2*time.Second)
}

// entryFromDiskT is entryFromDisk with an explicit probe budget. The startup
// path keeps the 2 s default (see the incident note below); only the
// background re-adoption loop, which blocks nothing, uses a longer one.
func entryFromDiskT(sandboxID string, timeout time.Duration) (*vmEntry, error) {
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	apiSock := filepath.Join(jailDir, "api.sock")
	if _, err := os.Stat(apiSock); err != nil {
		return nil, fmt.Errorf("no api.sock at %s", apiSock)
	}
	// Hard timeout on ch-remote — a stuck CH (kernel-paniced guest, blocked
	// kthread, etc) leaves api.sock on disk but doesn't reply. Without the
	// timeout the call hangs forever; recoverRunningVMs (which iterates) then
	// hangs the entire main() before heartbeatLoop ever starts. Observed in
	// vivo on h2: 3 956 jaildirs, one stuck CH, host-agent silent for 13 min.
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ch-remote", "--api-socket", apiSock, "info").Output()
	if err != nil {
		// The timeout note is for the LOG only. Nothing branches on the error
		// class: the caller decides on proof of life, not on why the probe
		// failed (the failure seen in prod on a healthy VM was a plain exit 1,
		// not a timeout).
		if ctx.Err() == context.DeadlineExceeded {
			return nil, fmt.Errorf("ch-remote info (VMM unresponsive after %s): %w", timeout, err)
		}
		return nil, fmt.Errorf("ch-remote info: %w", err)
	}
	var info struct {
		// vm.info's state: Created | Running | Shutdown | Paused | BreakPoint.
		State  string `json:"state"`
		Config struct {
			Net  []struct{ Tap, Mac string } `json:"net"`
			Cpus struct {
				BootVcpus int `json:"boot_vcpus"`
			} `json:"cpus"`
			Memory struct {
				Size int64 `json:"size"`
				// A live resize (live_resize.go) leaves size at the boot value
				// and records what virtio-mem added here.
				HotpluggedSize *int64 `json:"hotplugged_size"`
			} `json:"memory"`
			Vsock *struct {
				Cid uint32 `json:"cid"`
			} `json:"vsock"`
			// Passed-through devices: GPUs only (gpuDeviceArgs).
			Devices []struct{} `json:"devices"`
		} `json:"config"`
	}
	if err := json.Unmarshal(out, &info); err != nil {
		return nil, fmt.Errorf("info parse: %w", err)
	}
	if len(info.Config.Net) == 0 {
		return nil, fmt.Errorf("no net device in CH info")
	}
	tap := info.Config.Net[0].Tap
	mac := info.Config.Net[0].Mac
	// Bounds: mac comes straight out of the hypervisor's JSON. A short or
	// malformed value used to be sliced unchecked, and the panic landed in a
	// recovery goroutine that has no defer guard(), taking the whole agent
	// down. MACToOctets validates instead.
	hi, lo, err := recovery.MACToOctets(mac)
	if err != nil {
		return nil, err
	}
	// Restore-provenance survives agent restarts via the on-disk marker
	// (written by loadAndResume) — without this, a restarted agent would
	// forget the VM is ondemand-restored and the next stop would take an
	// incomplete memory snapshot (the exact bug the marker exists to stop).
	_, oerr := os.Stat(filepath.Join(jailDir, "resumed-ondemand"))
	// cpu/ramMb come from CH's own config — without them a recovered VM's
	// next stop writes Cpu:0/RamMb:0 into stop-meta and the disk-only
	// resume then cold-boots a 0-vCPU VM (failed-start; caught live
	// 2026-06-13 by the gate's restart-survival test, but the hazard
	// predates the gate: recovered warm-fork clones had it too).
	// The cid too: a disk-only stop persists it, and without it the next start
	// cold-boots on a random one.
	var cid uint32
	if info.Config.Vsock != nil {
		cid = info.Config.Vsock.Cid
	}
	// boot_vcpus is the CURRENT count: vm.resize rewrites it. Memory is not:
	// size stays the boot size and a live grow lands in hotplugged_size, so a
	// recovered VM that grew must not be recorded (and next cold-booted, and
	// capped) at the size it started with.
	ramBytes := info.Config.Memory.Size
	if h := info.Config.Memory.HotpluggedSize; h != nil && *h > 0 {
		ramBytes += *h
	}
	return &vmEntry{
		jailDir: jailDir, apiSock: apiSock, tapName: tap, mac: mac, vsockCid: cid,
		ip:              fmt.Sprintf("10.42.%d.%d", hi, lo),
		resumedOndemand: oerr == nil,
		chState:         info.State,
		// A burst VM (cpu_burst.go) is recorded at its charge, from its record,
		// not at its vCPUs: its next stop and resume are weighted by it.
		cpu:   adoptedCPU(sandboxID, info.Config.Cpus.BootVcpus),
		ramMb: int(ramBytes / (1024 * 1024)),
		gpus:  len(info.Config.Devices),
	}, nil
}

// trackVM inserts an entry into the in-memory maps and re-reserves its IP
// slot. Pulled out of the recovery helpers so both paths share the same
// commit step.
func trackVM(sandboxID string, v *vmEntry) {
	// entryFromDisk rebuilds an entry from ch-remote and cannot know the boot it
	// belongs to, so it leaves epoch 0. Stamp one here — the death-watcher below
	// uses it to tell ITS boot from a later one, and 0 == 0 would match every
	// re-adopted VM on the host.
	if v.epoch == 0 {
		v.epoch = bootEpochCounter.Add(1)
	}
	if v.gpus > 0 && v.gpuClaim == 0 {
		v.gpuClaim = gpuClaimOf(sandboxID) // adopted by initGPUs
	}
	vmsMu.Lock()
	vms[sandboxID] = v
	vmsMu.Unlock()
	var hi, lo int
	if n, _ := fmt.Sscanf(v.ip, "10.42.%d.%d", &hi, &lo); n == 2 {
		ipMu.Lock()
		usedIPs[(hi<<8)|lo] = true
		ipMu.Unlock()
	}
}

// reserveIPsFromLiveCH marks every IP a LIVE hypervisor is already using, read
// from that process's own kernel cmdline.
//
// WHY THIS RUNS BEFORE ANYTHING ELSE
// usedIPs lives in memory (network.go), so a host-agent restart starts with an
// empty pool. It was refilled only by trackVM, which runs per VM AFTER a
// successful entryFromDisk — and entryFromDisk talks to ch-remote with a 2 s
// timeout. A VM whose probe fails is deliberately HELD rather than reaped
// (handleRecoveryFailure), so it keeps running, keeps its address... and its
// slot looks free. The next allocIP() hands that address to a second live VM.
//
// The two then ARP-fight: DNS still resolves (a short UDP exchange with the
// gateway) while every TCP connection dies. Nothing is marked failed, both rows
// read 'running' and health is green, so it surfaces to the user as a session
// that hangs forever. Prod, 2026-08-04, after a host roll: two Kortix sandboxes
// on node-4 both holding 10.42.1.2, both with dead web traffic, for hours.
//
// /proc is the ground truth here and needs no cooperation from the guest, the
// jaildir or ch-remote: if a hypervisor is alive, its --cmdline still carries the
// pt_ip it booted with. Reserving from that makes the pool correct even for VMs
// recovery cannot otherwise rebuild.
//
// EXCEPT THAT SENTENCE IS ONLY TRUE OF A COLD BOOT, and that is this function's
// defect. `--cmdline` is the GUEST KERNEL command line; a VM restored from a
// snapshot never gets one, because its kernel is already running inside the
// restored memory image. So every RESUMED VM is invisible to a scan that keys
// on pt_ip — and on this fleet resume is the common path, not the rare one.
//
// MEASURED on prod 2026-08-17, right after a host roll:
//
//	host    live CH procs   IPs this scan reserved
//	.121         42                  36
//	.124         40                  36
//	.125          6                   1
//
// and read directly off .125's /proc: 5 hypervisors alive, 2 carrying pt_ip,
// 3 with no --cmdline at all. The guard then logged "reserved 1 in-use guest
// IP(s)", a number that reads exactly like success.
//
// WHY THAT IS THE DUPLICATE-IP BUG AND NOT A COSMETIC GAP. This scan does not
// only reserve; it populates liveHeldIP, which is the ONLY thing that stops
// reserveIPsFromStoppedSnaps recording a stopped owner for an address a live VM
// is sitting on. Miss a resumed VM here and the chain completes itself:
// stoppedIPOwner gains a claim on a live address, reclaimGuestIP takes its
// "this is being held FOR me" branch, finds holder == "" because recovery could
// not rebuild that VM either, and hands out an address already in use. Two VMs,
// one address: DNS resolves, TCP dies, the user reads it as "no internet", and
// the control plane's healer resolves it by STOPPING a live customer sandbox.
// That is 2026-08-04 (10.42.1.2) and 2026-08-11 (10.42.1.188), both "after a
// host roll", and the tell is in the logs — .125 ignored ZERO stale claims on
// live addresses because it only knew about one live address to ignore them
// against.
//
// THE FALLBACK USES A GROUND TRUTH THAT SURVIVES RESUME. Every hypervisor,
// cold-booted or restored, carries --api-socket <dataRoot>/vms/<sandboxID>/
// api.sock; reaper.go already maps a socket back to a sandbox that way. The
// vmdir it names still holds stop-snap/stop-meta.json, and its "ip" is the
// address the VM resumed onto — the same file reserveIPsFromStoppedSnaps
// already trusts for exactly this purpose.
//
// AND WHAT IS STILL UNRESOLVED IS NOW LOUD. A live hypervisor whose address we
// cannot determine by either route is precisely the condition that mints a
// duplicate, and the old log had no way to say so — it reported what it found
// and never what it missed.
func reserveIPsFromLiveCH() {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		// Fail LOUD and do not proceed silently: allocating from an empty pool
		// is precisely how duplicates are minted.
		log.Printf("[host-agent] WARNING: /proc unreadable (%v) — cannot reserve in-use IPs; "+
			"a new sandbox may collide with a running one", err)
		return
	}
	reserved, viaMAC, viaMeta, unresolved := 0, 0, 0, 0
	for _, e := range ents {
		if _, err := strconv.Atoi(e.Name()); err != nil {
			continue
		}
		if !procMayBeCH("/proc", e.Name()) {
			continue // comm rules it out without touching its memory (procread.go)
		}
		b, err := procCmdline(e.Name())
		if err != nil {
			continue // exited mid-scan, or wedged inside its own exit (procread.go)
		}
		raw := string(b)
		fields := strings.Split(strings.TrimRight(raw, "\x00"), "\x00")
		if len(fields) == 0 || !isCHArgv0(fields[0]) {
			continue
		}
		_, ip := recovery.ParseCHArgvTapIP(raw)
		if ip == "" {
			// RESTORED VM: no guest kernel command line, so no pt_ip. Decode the
			// address from the guest MAC in the very config.json CH was told to
			// restore from. See ipFromRestoreConfig for why this is the route
			// that actually covers this fleet.
			if macIP := ipFromRestoreConfig(fields); macIP != "" {
				ip = macIP
				viaMAC++
			}
		}
		if ip == "" {
			// Last resort: a stop-meta, if this VM happens to have one. Kept
			// because it costs nothing and covers a restore whose config.json is
			// unreadable — but it is NOT load-bearing, and prod measured it
			// resolving zero VMs (node-4, 2026-08-17).
			if sid := chSandboxIDFromArgv(fields); sid != "" {
				if metaIP := ipFromStopMeta(filepath.Join(dataRoot, "vms", sid)); metaIP != "" {
					ip = metaIP
					viaMeta++
				}
			}
		}
		oct, ok := recovery.IPOct(ip)
		if ip == "" || !ok {
			// No route produced a pool address for a hypervisor that is ALIVE.
			// Its address is now allocatable, which is how a duplicate starts;
			// say so rather than counting it as nothing.
			unresolved++
			log.Printf("[host-agent] WARNING: live cloud-hypervisor pid %s has no resolvable guest IP "+
				"(no pt_ip on its cmdline, no guest MAC in its restore config, no usable stop-meta) — "+
				"its address stays in the free pool and may be handed to a second VM", e.Name())
			continue
		}
		ipMu.Lock()
		if !usedIPs[oct] {
			usedIPs[oct] = true
			reserved++
		}
		// Remember that a LIVE VM holds this one, not merely that it is taken.
		// reserveIPsFromStoppedSnaps runs next and needs to tell the two apart:
		// a stopped box may name this address in its stale stop-meta, and
		// recording it as an owner would license its resume to evict the running
		// VM. See liveHeldIP.
		liveHeldIP[oct] = struct{}{}
		ipMu.Unlock()
	}
	// Per-route counts, because the previous version of this line could report
	// success while a whole CLASS of VM went unresolved: it said only how many
	// it found. viaMAC vs viaMeta is what makes a future blind spot visible —
	// prod's "0 resolved from stop-meta" was the tell nobody had a number for.
	log.Printf("[host-agent] reserved %d in-use guest IP(s) from live hypervisors before recovery "+
		"(%d resolved from the guest MAC in a restore config because the VM was RESTORED and has no "+
		"pt_ip; %d from stop-meta; %d live hypervisor(s) UNRESOLVED)", reserved, viaMAC, viaMeta, unresolved)
	if unresolved > 0 {
		captureErr(fmt.Errorf("%d live cloud-hypervisor process(es) have no resolvable guest IP after recovery; "+
			"their addresses remain allocatable and a second VM may be handed one (duplicate guest IP: DNS "+
			"resolves, TCP dies)", unresolved),
			"ip-reserve-unresolved", map[string]string{"host": hostID, "unresolved": strconv.Itoa(unresolved)})
	}
}

// chSandboxIDFromArgv returns the sandbox a live hypervisor belongs to, read
// from --api-socket <dataRoot>/vms/<sandboxID>/api.sock. Same mapping reaper.go
// uses; it is the one identifier a RESUMED VM still carries, since it is a host
// path CH was launched with rather than anything handed to the guest.
func chSandboxIDFromArgv(fields []string) string {
	for i, f := range fields {
		if f == "--api-socket" && i+1 < len(fields) {
			parts := strings.Split(fields[i+1], "/")
			if len(parts) >= 2 {
				return parts[len(parts)-2]
			}
			return ""
		}
	}
	return ""
}

// chRestoreSourceDir returns the directory a live hypervisor was restored from,
// read from its own --restore source_url=file://<dir>[,opt=…] argument.
//
// It is a HOST path CH was launched with, so — unlike --cmdline — it survives
// into a restored VM's argv. All three restore sites build it the same way:
// pause.go (stop-snap resume), snapshot.go (restore) and snapshot.go
// (warm-fork clone).
func chRestoreSourceDir(fields []string) string {
	const pfx = "source_url=file://"
	for i, f := range fields {
		if f != "--restore" || i+1 >= len(fields) {
			continue
		}
		// The value is a comma-separated option list; source_url is one of them
		// and the others (resume=true, memory_restore_mode=ondemand) are not
		// always present or ordered.
		for _, part := range strings.Split(fields[i+1], ",") {
			if strings.HasPrefix(part, pfx) {
				return strings.TrimPrefix(part, pfx)
			}
		}
	}
	return ""
}

// ipFromRestoreConfig returns the guest address of a RESTORED hypervisor,
// decoded from the MAC in the CH config.json it was restored from.
//
// WHY THIS ROUTE AND NOT ANOTHER. A restored VM has no guest kernel command
// line, so no pt_ip — that is what #681 correctly identified. What #681 then
// reached for was the stop-meta, on the reasoning "no pt_ip => resumed from a
// stop => stop-meta exists". Measured on prod node-4 the morning after it
// shipped: 38 live hypervisors, 36 resolved from pt_ip, and stop-meta resolved
// ZERO. The two it missed were WARM FORKS — restored at CREATE time, never
// stopped, so no stop-snap has ever existed for them. Their jailDirs hold
// snap/ instead. Both were live customer VMs whose addresses (10.42.1.210,
// 10.42.1.211) sat in the free pool for eight days.
//
// The MAC is the piece of addressing that travels INSIDE the snapshot, so it is
// present for every restored VM regardless of which path restored it, and
// network.go mints it as 02:42:00:00:HI:LO for exactly this reason: "that
// mac↔ip is recoverable on snapshot restore". The convention was designed for
// this and had never been read back.
//
// Only nets whose MAC this host minted decode (guestMACToIP rejects the rest),
// so a guest with an extra or foreign NIC cannot fabricate a reservation.
func ipFromRestoreConfig(fields []string) string {
	dir := chRestoreSourceDir(fields)
	if dir == "" {
		return ""
	}
	b, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		return ""
	}
	var cfg struct {
		Net []struct {
			Mac string `json:"mac"`
		} `json:"net"`
	}
	if json.Unmarshal(b, &cfg) != nil {
		return ""
	}
	for _, n := range cfg.Net {
		if ip := guestMACToIP(n.Mac); ip != "" {
			return ip
		}
	}
	return ""
}

// ipFromStopMeta returns the guest address recorded in a vmdir's
// stop-snap/stop-meta.json, or "" if there is nothing readable there. For a
// RESUMED VM this is the address it came back on: loadAndResume reuses the
// stop-meta's ip/mac/tap verbatim rather than allocating a new one.
func ipFromStopMeta(jailDir string) string {
	b, err := os.ReadFile(filepath.Join(jailDir, "stop-snap", "stop-meta.json"))
	if err != nil {
		return ""
	}
	var prev stopSnapMeta
	if json.Unmarshal(b, &prev) != nil {
		return ""
	}
	return prev.IP
}

// reserveIPsFromStoppedSnaps reserves the guest address of every STOPPED but
// still-resumable sandbox on this host.
//
// reserveIPsFromLiveCH above covers running VMs by scanning /proc for live
// hypervisors. A stopped sandbox has no process, so it is invisible to that
// scan — and its IP was deliberately released at pause time so the pool is not
// pinned by boxes that may never come back. The consequence, which bit
// production on 2026-08-07 after a routine host roll:
//
//  1. host-agent restarts (deploy, roll, crash). usedIPs is rebuilt from
//     live hypervisors only.
//  2. a NEW sandbox is created and allocIP hands out 10.42.1.15 — an address a
//     stopped sandbox is still holding in its stop-meta.json.
//  3. the user starts that stopped sandbox. reclaimGuestIP finds the address
//     taken and correctly REFUSES to double-allocate (a duplicate guest IP is
//     the 2026-08-05 outage: DNS resolves, TCP dies, and it reads to the user
//     as "no internet").
//  4. the CP falls back to sandbox.restore_from_backup. The box comes back —
//     but COLD, from a filesystem backup, ~40s instead of ~2s, and the guest
//     RAM in stop-snap is discarded. The user silently loses the entire point
//     of a stateful stop: every process, every open file, everything in memory
//     since their last backup.
//
// Step 4 is the damage, and nothing in the chain reports it as data loss.
//
// So: an address belongs to a stopped sandbox until that sandbox is gone. The
// jaildir IS the ownership record — archive and delete both remove it (see
// sandbox.archive, which rm -rf's the dir after uploading), so a box that can
// never resume stops holding its address automatically. No CP round-trip, no
// new state to keep in sync, and it runs at exactly the same point in recovery
// as the live-hypervisor scan.
//
// Capacity is not a concern: the pool is the /16 10.42.1.1-10.42.255.254 (see
// network.go — an earlier version of this line said /24 and was wrong) and the
// resumable set is the running plus stopped population, measured at 47-94 per
// host in production.
// stoppedIPOwner maps a reserved pool index to EVERY stopped sandbox whose own
// stop-snap claims it. Guarded by ipMu, like usedIPs.
//
// Without it a reservation is anonymous, and reclaimGuestIP cannot tell "this
// address is held by a DIFFERENT sandbox" (refuse — a duplicate guest IP is the
// 2026-08-05 outage) from "this address is being held FOR this sandbox" (allow —
// it is the whole point of holding it).
//
// A SET, not one owner: an address is reused over a host's lifetime, so many
// stopped sandboxes legitimately carry the same one in their stop-meta. Prod
// had NINE stopped boxes claiming 10.42.1.14 on one host. Keeping a single
// owner meant the last directory walked won and the other eight were refused
// their own address — the very regression this map was added to fix, just
// narrower. Only one of them can ultimately have it; whichever resumes first
// takes it and the rest are re-placed by the CP (see the ipHeldByLiveNeighbour
// path in api/sandboxes.ts), which preserves their memory image on another host.
var stoppedIPOwner = map[int]map[string]struct{}{}

// settleStoppedIP decides what becomes of a guest address when its VM goes
// down: HELD for the sandbox that is now stopped, or returned to the pool.
//
// reserveIPsFromStoppedSnaps below builds that hold exactly ONCE, at agent
// startup, and reclaimGuestIP deletes it the first time the box resumes. Nothing
// rebuilt it on the next stop, so after a single stop→start→stop a sandbox's
// address had NO protection at all and the monotonic allocIP cursor handed it to
// the next create — the 2026-08-07 failure the startup pass was added to stop,
// re-armed. Measured on prod over the 14 days to 2026-08-13: 64 start_replace_needed
// events, and the address of every box that stopped after its agent last
// restarted was unprotected the whole time it sat stopped.
//
// The stop-meta is the test, not `keepDisk` alone: the wedged-VMM stops
// (pauseAndSave's pause/snapshot failures) also keep the disk, but they wipe
// stop-snap/ and write no meta, so those boxes can never resume onto this
// address and holding it would drain the pool for nothing.
func settleStoppedIP(sandboxID, jailDir, ip string, keepDisk bool) {
	var hi, lo int
	if n, _ := fmt.Sscanf(ip, "10.42.%d.%d", &hi, &lo); n != 2 {
		return
	}
	if _, err := os.Stat(filepath.Join(jailDir, "stop-snap", "stop-meta.json")); keepDisk && err == nil {
		holdStoppedIP(sandboxID, (hi<<8)|lo)
		return
	}
	releaseIP((hi << 8) | lo)
}

// holdStoppedIP keeps idx out of the pool AND records who it is being held for,
// which is what makes it a reservation rather than an anonymous occupancy: the
// owner gets it back on resume (reclaimGuestIP), everybody else is refused.
func holdStoppedIP(sandboxID string, idx int) {
	ipMu.Lock()
	defer ipMu.Unlock()
	recordStopClaimLocked(sandboxID, idx)
	usedIPs[idx] = true
	if stoppedIPOwner[idx] == nil {
		stoppedIPOwner[idx] = map[string]struct{}{}
	}
	stoppedIPOwner[idx][sandboxID] = struct{}{}
}

// stopClaims maps a pool index to EVERY sandbox on this host whose stop-meta
// names it: the resumable boxes that need that exact address back. Guarded by
// ipMu.
//
// stoppedIPOwner is NOT that set. It is "who holds the address while nothing
// runs on it" and reclaimGuestIP wipes it the moment one claimant takes the
// address. After the wipe the siblings' stop-snaps still carried the address
// but nothing in memory said so: when the taker stopped or was deleted, releaseIP
// returned the address to the pool and allocIP handed it to a brand-new box. That
// is how one address (10.42.2.1 on one host) ended up in ~20 sandbox rows, and
// every later resume of a sibling hit the "already reserved" refusal. allocIP
// now skips any index with a claim. The jail is the record: releaseStoppedIPHold
// drops the claim when it goes, and a host-agent restart rebuilds the whole set
// from the stop-metas (reserveIPsFromStoppedSnaps).
var stopClaims = map[int]map[string]struct{}{}

// stopClaimOf is the reverse index of stopClaims: a sandbox has one stop-meta,
// so one claim. Guarded by ipMu.
var stopClaimOf = map[string]int{}

// recordStopClaimLocked moves sandboxID's claim to idx. A box can stop on a
// different address than its last stop-meta named (a disk-only start on a fresh
// address, a restore from backup); its old claim and the stopped hold that came
// with it would otherwise outlive the stop-meta that justified them, pinning
// that address until the box is deleted. Caller holds ipMu.
func recordStopClaimLocked(sandboxID string, idx int) {
	if old, ok := stopClaimOf[sandboxID]; ok && old != idx {
		dropStopClaimLocked(sandboxID, old)
		if owners := stoppedIPOwner[old]; owners != nil {
			delete(owners, sandboxID)
			if len(owners) == 0 {
				// An empty set proves nothing runs on it (a taker wipes the set),
				// so with its last holder gone the address is free.
				delete(stoppedIPOwner, old)
				delete(usedIPs, old)
			}
		}
	}
	if stopClaims[idx] == nil {
		stopClaims[idx] = map[string]struct{}{}
	}
	stopClaims[idx][sandboxID] = struct{}{}
	stopClaimOf[sandboxID] = idx
}

func dropStopClaimLocked(sandboxID string, idx int) {
	if set := stopClaims[idx]; set != nil {
		delete(set, sandboxID)
		if len(set) == 0 {
			delete(stopClaims, idx)
		}
	}
	delete(stopClaimOf, sandboxID)
}

// startResumeIPPrecheck answers, without side effects, whether a sandbox.start
// can take the guest address its memory image carries. The local stop-meta is
// authoritative; hint (the control plane's recorded address) stands in only when
// the memory image is still in S3. A disk-only box cold-boots and takes a fresh
// address on refusal, so it is never refused here. Anything unreadable returns
// nil: the real claim inside loadAndResumeLocked decides.
func startResumeIPPrecheck(sandboxID, hint string, refs *SnapRefs) error {
	ip := ""
	b, err := os.ReadFile(filepath.Join(dataRoot, "vms", sandboxID, "stop-snap", "stop-meta.json"))
	switch {
	case err == nil:
		var m stopSnapMeta
		if json.Unmarshal(b, &m) != nil || m.DiskOnly {
			return nil
		}
		ip = m.IP
	case refs != nil && refs.HasMemory():
		ip = hint
	}
	if ip == "" {
		return nil
	}
	// Asked only right before an authoritative fetch, whose stop-meta registers
	// this box's claim on ip: answer for the box as it will be after the fetch.
	return precheckArrivingResumeIP(sandboxID, ip)
}

// reserveStoppedIPFromJail registers a stop-snap that appeared after startup,
// most notably sandbox.unarchive. The startup sweep cannot see an archive that
// is still in S3, so extracting it without updating this in-memory index leaves
// its baked guest IP available to the next create until the agent restarts.
//
// usedIPs-with-no-owner means a live hypervisor or an in-flight allocation owns
// the address. Never turn that into a stopped reservation: reclaimGuestIP would
// otherwise let the unarchived sandbox evict a live VM. An existing owner SET,
// however, is the legitimate multi-stopped-sibling case; add this claimant.
func reserveStoppedIPFromJail(sandboxID, jailDir string) bool {
	b, err := os.ReadFile(filepath.Join(jailDir, "stop-snap", "stop-meta.json"))
	if err != nil {
		return false
	}
	var m stopSnapMeta
	if json.Unmarshal(b, &m) != nil || m.IP == "" {
		return false
	}
	idx, ok := recovery.IPOct(m.IP)
	if !ok {
		return false
	}

	ipMu.Lock()
	defer ipMu.Unlock()
	// The claim is recorded even when the address is occupied right now: the
	// stop-snap still needs it, so allocIP must keep it out of the pool once the
	// occupant leaves.
	recordStopClaimLocked(sandboxID, idx)
	if owners := stoppedIPOwner[idx]; owners != nil {
		usedIPs[idx] = true
		owners[sandboxID] = struct{}{}
		return true
	}
	if usedIPs[idx] {
		// Occupied by a live/in-flight guest, not held by stopped snapshots.
		return false
	}
	usedIPs[idx] = true
	stoppedIPOwner[idx] = map[string]struct{}{sandboxID: {}}
	return true
}

// releaseStoppedIPHold drops a sandbox's hold. Called from EVERY path that
// removes vms/<id> — delete, archive, post-migration delete_dir, and the
// heartbeat's reapDisk — because the jaildir IS the ownership record: a box with
// no jaildir here can never resume here, so a hold that outlives it is a lie the
// allocator believes. allocIP never reuses a held address, so an unreleased hold
// is a permanent one-way drain on the /16 (10.42.1.1-10.42.255.254) for the life
// of the process; ams-1 carries 761 jaildirs today, so this accumulates.
//
// Freeing usedIPs only when the last claimant leaves is load-bearing twice over.
// Several stopped boxes legitimately claim one reused address (prod had NINE),
// and a live VM never appears here at all — reclaimGuestIP deletes the whole
// owner set the moment a VM actually takes the address, and allocIP skips
// anything in usedIPs. So a non-empty owner set proves nothing is running on it.
func releaseStoppedIPHold(sandboxID string) {
	ipMu.Lock()
	defer ipMu.Unlock()
	if idx, ok := stopClaimOf[sandboxID]; ok {
		dropStopClaimLocked(sandboxID, idx)
	}
	for idx, owners := range stoppedIPOwner {
		if _, held := owners[sandboxID]; !held {
			continue
		}
		delete(owners, sandboxID)
		if len(owners) == 0 {
			delete(stoppedIPOwner, idx)
			delete(usedIPs, idx)
		}
	}
}

// dropStoppedIPClaim removes sandboxID from every stopped-owner set without
// freeing the address: it is for a box whose reclaim was refused because a live
// VM holds the address, so usedIPs must stay set for that VM.
func dropStoppedIPClaim(sandboxID string) {
	ipMu.Lock()
	defer ipMu.Unlock()
	for idx, owners := range stoppedIPOwner {
		delete(owners, sandboxID)
		if len(owners) == 0 {
			delete(stoppedIPOwner, idx)
		}
	}
}

// liveHeldIP is the set of pool indices a RUNNING hypervisor held at recovery,
// filled by reserveIPsFromLiveCH (which runs first) and read by
// reserveIPsFromStoppedSnaps (which runs second). Guarded by ipMu.
//
// usedIPs alone cannot answer the question that matters here. It says "taken";
// it does not say "taken by something that is running right now". Both
// reservation passes set it, so by the time the stopped pass looks, a live VM's
// address and an address a previous stopped sibling just reserved are
// indistinguishable — and treating them alike is the 2026-08-11 duplicate.
var liveHeldIP = map[int]struct{}{}

func reserveIPsFromStoppedSnaps() {
	entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err != nil {
		// No vms dir yet (fresh host) is normal; anything else is worth saying
		// out loud, because proceeding means the pool looks emptier than it is.
		if !os.IsNotExist(err) {
			log.Printf("[host-agent] WARNING: cannot list %s (%v) — stopped sandboxes' IPs are NOT reserved; "+
				"a new sandbox may take one and that box will lose its memory snapshot on resume",
				filepath.Join(dataRoot, "vms"), err)
		}
		return
	}
	reserved, skipped, conflicted := 0, 0, 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dataRoot, "vms", e.Name(), "stop-snap", "stop-meta.json"))
		if err != nil {
			continue // running, or never stopped — the live-CH scan owns those
		}
		var m stopSnapMeta
		if err := json.Unmarshal(b, &m); err != nil || m.IP == "" {
			skipped++
			continue
		}
		// Same conversion the live-hypervisor scan uses, so both paths index the
		// pool identically.
		idx, ok := recovery.IPOct(m.IP)
		if !ok {
			skipped++
			continue
		}
		ipMu.Lock()
		// Every stop-snap's claim, including those on a live-held address below:
		// the box still needs it back once the live VM leaves.
		recordStopClaimLocked(e.Name(), idx)
		if !usedIPs[idx] {
			usedIPs[idx] = true
			reserved++
		}
		// Record the OWNER. Reserving without it makes the address look occupied
		// by nobody, and reclaimGuestIP then refuses to hand a stopped sandbox
		// its OWN address on resume ("already reserved on this host (live
		// hypervisor or in-flight allocation)") — which breaks the very resume
		// this reservation exists to protect. Seen in prod within an hour of the
		// first roll.
		// NOT IF A LIVE VM IS ON IT. A stop-meta records the address the box had
		// when it stopped, and that address is reused: while it sat stopped, the
		// pool can legitimately have handed it to a sandbox that is now RUNNING.
		// Recording ownership anyway is what minted the 2026-08-11 duplicate —
		// reclaimGuestIP saw "this address is being held FOR me", took it, and
		// two live VMs shared 10.42.1.188 until the control plane stopped one of
		// them. The stale claim loses; the running VM keeps its address and this
		// box is re-placed by the CP on resume, memory image intact.
		//
		// Deliberately NOT keyed on usedIPs: a sibling stopped box that named
		// this address a moment ago in this same loop also sets usedIPs, and
		// those siblings are exactly the multi-claimant case stoppedIPOwner is a
		// SET to support (prod had NINE claiming 10.42.1.14).
		if _, live := liveHeldIP[idx]; live {
			conflicted++
			ipMu.Unlock()
			continue
		}
		if stoppedIPOwner[idx] == nil {
			stoppedIPOwner[idx] = map[string]struct{}{}
		}
		stoppedIPOwner[idx][e.Name()] = struct{}{}
		ipMu.Unlock()
	}
	log.Printf("[host-agent] reserved %d guest IP(s) held by stopped-but-resumable sandboxes (%d unparseable, %d stale claims on live addresses ignored)", reserved, skipped, conflicted)
}

func recoverRunningVMs() {
	// FIRST: reserve every address a live hypervisor already holds. Must precede
	// any path that can call allocIP(), or a restart can hand a running VM's IP
	// to a new sandbox (see the function comment).
	reserveIPsFromLiveCH()
	// THEN: the same for stopped-but-resumable sandboxes, which have no process
	// for the scan above to find. Without this a routine host roll silently
	// downgrades a stateful resume to a cold restore-from-backup and the user
	// loses their guest RAM (2026-08-07).
	reserveIPsFromStoppedSnaps()
	// And the addresses baked into this host's snapshot templates.
	refreshTemplateIPClaims()

	entries, err := os.ReadDir(filepath.Join(dataRoot, "vms"))
	if err != nil {
		return
	}
	// Register every jail a live hypervisor still serves as HELD before probing
	// anything. From this instant the owned set and isPendingRecovery are right
	// for every live VM, whatever its probe later says; a probe that answers
	// moves it into vms[], one that fails leaves it held. Nothing below may
	// read a slow probe as a reason to kill.
	preIdx, preOK := scanCHProcs()
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "sbx_") {
			continue
		}
		apiSock := filepath.Join(dataRoot, "vms", e.Name(), "api.sock")
		if _, err := os.Stat(apiSock); err != nil {
			continue
		}
		// A failed /proc scan cannot prove death: hold every socketed jail.
		if pid := preIdx[apiSock]; pid > 0 || !preOK {
			addPending(e.Name(), newHeldVM(e.Name(), pid))
		}
	}
	// Parallelize the ch-remote probes so a host with N live VMs doesn't
	// take N×timeout to come up. Each entryFromDisk runs in its own
	// goroutine with its own 2 s context (set inside the helper). A
	// semaphore caps concurrency so we don't fork-bomb ch-remote on a host
	// with hundreds of jaildirs.
	type result struct {
		name string
		v    *vmEntry
		err  error
	}
	const maxParallel = 32
	sem := make(chan struct{}, maxParallel)
	var wg sync.WaitGroup
	resCh := make(chan result, len(entries))
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), "sbx_") {
			continue
		}
		// Cheap pre-check — most jaildirs are stopped (no api.sock); skip the
		// goroutine spawn entirely for those.
		apiSock := filepath.Join(dataRoot, "vms", e.Name(), "api.sock")
		if _, err := os.Stat(apiSock); err != nil {
			continue
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(name string) {
			defer wg.Done()
			defer func() { <-sem }()
			v, err := entryFromDisk(name)
			resCh <- result{name, v, err}
		}(e.Name())
	}
	wg.Wait()
	close(resCh)
	// One /proc walk for the whole batch. A failed probe is NOT proof that the
	// VM is dead: only the absence of a hypervisor bound to its api.sock is.
	sockIdx, procScanOK := scanCHProcs()
	if !procScanOK {
		log.Printf("[host-agent] recovery: /proc scan failed: holding every unprobed VM rather than assuming it is dead")
	}
	recovered, held := 0, 0
	for r := range resCh {
		if r.err != nil {
			held += handleRecoveryFailure(r.name, r.err, sockIdx, procScanOK)
			continue
		}
		// A GPU VM that answered and has no process may have exited in between.
		// Tracked, it would have no death-watcher: ask it again.
		if r.v.gpus > 0 && sockIdx[r.v.apiSock] == 0 {
			v, err := entryFromDisk(r.name)
			if err != nil {
				idx, ok := scanCHProcs()
				held += handleRecoveryFailure(r.name, err, idx, ok)
				continue
			}
			r.v = v
		}
		// The probe answered, so there is evidence to judge a ghost on.
		if ghost, _ := killIfGhost(r.name, r.v); ghost {
			continue
		}
		// trackVM before dropPending, so the VM is never in neither set.
		trackVM(r.name, r.v)
		dropPending(r.name)
		// FMEA G8: attach a death-watcher so a recovered CH that later dies
		// releases its TAP/IP/GPU promptly (it's not our child → PID-poll).
		pid := sockIdx[r.v.apiSock]
		if pid == 0 && (!procScanOK || r.v.gpus > 0) {
			pid = findCHPidForSock(r.v.apiSock)
		}
		if pid > 0 {
			go watchCHByPid(r.name, pid, r.v.epoch)
		}
		recovered++
	}
	// Keep this line first and unchanged: the deploy gate greps for it.
	log.Printf("[host-agent] recovered %d in-flight VMs from disk", recovered)
	if held > 0 {
		log.Printf("[host-agent] %d VM(s) held for recovery retry (live CH, probe failed)", held)
		if recovered == 0 {
			log.Printf("[host-agent] WARNING: every recovery probe failed; suspect a ch-remote/CH-info incompatibility, not dead VMs")
		}
	}
}

func recoverOneFromDisk(sandboxID string) (*vmEntry, error) {
	v, err := entryFromDisk(sandboxID)
	if err != nil {
		return nil, err
	}
	markAdoptedUnhydrated(sandboxID)
	trackVM(sandboxID, v)
	rehydrateAdoptedVM(sandboxID)
	if pid := findCHPidForSock(v.apiSock); pid > 0 {
		go watchCHByPid(sandboxID, pid, v.epoch) // FMEA G8: death-watcher for the re-adopted CH
	}
	log.Printf("[recover-on-demand] %s reconstructed from disk (ip=%s tap=%s)", sandboxID, v.ip, v.tapName)
	return v, nil
}

// pauseAndSave + loadAndResume + stopSnapMeta moved to pause.go

// untrackVM drops a VM's entry and ends its claim on its GPUs. The VM may still
// be alive here: its devices are not reset before it has let go of them (gpu.go).
// Requires vmsMu.
func untrackVM(sandboxID string) {
	if v := vms[sandboxID]; v != nil {
		releaseGPUs(v.gpuClaim)
	}
	delete(vms, sandboxID)
}

// teardownVM is the shared kill path for both stop variants — kills CH,
// tears down the TAP, releases the IP slot. The keepDisk
// flag controls whether the per-VM jail dir on disk and any GPU passthrough
// stays put (pause path) or is reclaimed (delete path).
//
// Map deletion happens BEFORE the kill so a concurrent op can't find the
// half-destroyed entry and try to act on it.
//
// sandbox.delete plans its call (planDeleteTeardown, teardown_yield.go): the
// plan records what the teardown spent and, under PT_TEARDOWN_YIELD while VMs
// are coming up, sends the TAP's teardown and the address's release to the
// deferred queue once the hypervisor is reaped and moves the jail out of vms/
// by a rename into vms-trash.
func teardownVM(sandboxID string, keepDisk bool) {
	t := takeDeleteTeardownPlan(sandboxID, keepDisk)
	deferNet := t.deferNet
	// Credentials go first, unconditionally and before the early return: a
	// sandbox that is no longer in vms[] is a sandbox nothing on this host is
	// entitled to hold a credential for, and the "not in the map" path is
	// exactly the one a stopped-then-deleted box takes.
	zeroizeSandbox(sandboxID, "vm teardown")
	forgetPlatformAgentState(sandboxID)
	forgetGuestLiveness(sandboxID)
	dropStagedRunEnv(sandboxID) // bootenv.go: it holds the boot's credentials
	dropGuestChores(sandboxID)  // guest_chores.go: a guest going away needs no upkeep
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	if ok {
		untrackVM(sandboxID)
	}
	vmsMu.Unlock()
	if !ok {
		return
	}
	t.tracked = true
	// A tracked child's TAP goes while the kernel tears the killed VM down.
	// That teardown (unmapping guest RAM, destroying the KVM VM) took 124-270
	// ms after SIGTERM on prod, and the TAP's ip/nft work (~230 ms) used to
	// wait behind it (2026-10-29). For a tracked child the Wait inside
	// killCHAndWait is proof of death, and the only survivor it can report is
	// one wedged in its own exit with no vCPU left, so taking its TAP early
	// cannot cut off a running guest. A recovery-rebuilt entry (cmd == nil)
	// has no such proof and keeps the old order below.
	var tapGone chan struct{}
	if v.tapName != "" && v.cmd != nil && v.cmd.Process != nil && !deferNet {
		tapGone = make(chan struct{})
		go func() {
			defer close(tapGone)
			teardownTAPBehindStarts(v.tapName)
		}()
	}
	// PT_TEARDOWN_IDLE_WEIGHT=1 (teardown_idle.go): an exec-priority boost ends
	// before killCHAndWait lowers the scope, so its put-back cannot undo that.
	if teardownIdleWeightOn() {
		endExecPriority(sandboxID, "teardown")
	}
	tKill := time.Now()
	survivors := killCHAndWait(v.cmd, v.jailDir)
	t.kill = time.Since(tKill)
	if len(survivors) == 0 {
		chUIDJailReleased(sandboxID) // ch_pervm_uid.go: a per-VM uid's jail is root's again
	}
	chUIDKick() // ch_pervm_uid.go: the uid itself goes back once nothing runs as it
	tNet := time.Now()
	if tapGone != nil {
		<-tapGone
	}
	if len(survivors) > 0 {
		// A hypervisor on this jail outlived SIGKILL, so the VM is still
		// running. For a tracked child the Wait inside killCHAndWait is proof of
		// death and this never fires; it is the recovery-rebuilt entries
		// (cmd == nil, which skip that Wait entirely) that used to walk straight
		// into the teardown below and free a live VM's address and NIC.
		//
		// Everything past this point describes a machine that is gone: deleting
		// its TAP, returning its address to the pool, removing its disk. Do none
		// of it. Hold the address and report; a later teardown, or the next agent
		// start, reclaims it once the process is actually dead.
		holdGuestIPForSurvivingCH(sandboxID, v.ip, survivors, "teardown")
		t.net = time.Since(tNet)
		return
	}
	if deferNet {
		// The TAP is dead (its hypervisor is reaped) and stays on the bridge with
		// its bindings until the queue runs it; its address stays out of the pool
		// until then. Nothing here is "stopped": keepDisk is false.
		if v.tapName != "" || guestIPIndex(v.ip) >= 0 {
			deferTeardown(sandboxID, v.tapName, v.ip)
			t.deferred = true
		}
		t.net = time.Since(tNet)
		tFiles := time.Now()
		if err := trashDeletedJail(sandboxID, v.jailDir); err != nil {
			log.Printf("[host-agent] sandbox %s: jail %s not removed: %v", sandboxID, v.jailDir, err)
		}
		t.files = time.Since(tFiles)
		releaseStoppedIPHold(sandboxID) // an earlier stop's claim lived in this jail
		log.Printf("[host-agent] sandbox %s stopped (deferred ip=%s tap=%s)", sandboxID, v.ip, v.tapName)
		return
	}
	if v.tapName != "" && tapGone == nil {
		teardownTAPBehindStarts(v.tapName)
	}
	if v.ip != "" {
		// HOLD, don't release, when this teardown leaves a resumable stop-snap
		// behind: the address is still spoken for by a box that will come back to
		// it. See settleStoppedIP.
		settleStoppedIP(sandboxID, v.jailDir, v.ip, keepDisk)
	}
	t.net = time.Since(tNet)
	if keepDisk {
		// jailDir kept on disk so resume can find rootfs + stop-snap.
		log.Printf("[host-agent] sandbox %s paused (kept disk, ip=%s held for its resume, tap=%s)", sandboxID, v.ip, v.tapName)
		return
	}
	tFiles := time.Now()
	_ = os.RemoveAll(v.jailDir)
	t.files = time.Since(tFiles)
	releaseStoppedIPHold(sandboxID) // an earlier stop's claim lived in this jail
	log.Printf("[host-agent] sandbox %s stopped (released ip=%s tap=%s)", sandboxID, v.ip, v.tapName)
}

func stopVM(sandboxID string)         { teardownVM(sandboxID, false) }
func stopVMKeepDisk(sandboxID string) { teardownVM(sandboxID, true) }

// removeSandboxLocalArtifacts force-removes EVERY on-disk home of a sandbox on
// this host: the jaildir (rootfs.ext4 + stop-snap memory dump), its explicit
// snapshots, and its local archive/backup tarballs. Called from sandbox.delete
// after the (best-effort) VM teardown — the CP only enqueues delete for a row it
// has already stamped deleted_at, so nothing live is ever touched.
//
// The archive tarball is the load-bearing addition: archive/<id>.tar.zst is the
// tier-3 offload copy kept as a local hot cache after an S3 upload. A stopped or
// archived box that then gets deleted USED to leave this multi-GB tar orphaned
// forever — the CP's soft-delete reaper only reaps the S3 object, never the local
// file. Root cause of the ~394 GB archive/ pileup on prod host .119 (115 orphan
// tarballs, 89 of them for boxes the DB already considered deleted). backups/<id>
// gets the same cleanup for symmetry (usually S3-only, so a no-op).
//
// Idempotent: RemoveAll / Remove on a missing path is a no-op, so at-least-once
// redelivery of sandbox.delete is safe. Every path is strictly id-scoped.
func removeSandboxLocalArtifacts(sandboxID string) error {
	if sandboxID == "" || strings.ContainsAny(sandboxID, "/\\") {
		return nil
	}
	forgetVolRootBoot(sandboxID) // bootenv.go
	// snap-upload: the reflink clone a stop-snapshot upload reads from. It lives
	// outside the jaildir on purpose (see snapUploadStagingDir), so reaping vms/
	// cannot reach it. Unlinking it under an upload that is still running is safe
	// and correct — the goroutine's open FDs keep reading the bytes it already
	// had, and uploadVMDirToS3 opens rootfs, then memory, then the sidecars in
	// sequence, so a later open that fails just yields partial refs, which the
	// HasRootfs && HasMemory guard refuses to publish.
	//
	// The jaildir is going, so the address it was holding must go with it.
	releaseStoppedIPHold(sandboxID)
	for _, dir := range []string{"vms", "snap-upload"} {
		if err := os.RemoveAll(filepath.Join(dataRoot, dir, sandboxID)); err != nil {
			log.Printf("[host-agent] sandbox.delete %s: remove %s/ failed: %v", sandboxID, dir, err)
		}
	}
	// snapshots/<id>: every snapshot but the durable ones, which outlive the
	// sandbox until each is deleted itself (snapshot_durable.go).
	removeSnapshotsKeepingDurable(sandboxID)
	for _, tarDir := range []string{"archive", "backups"} {
		p := filepath.Join(dataRoot, tarDir, sandboxID+".tar.zst")
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			log.Printf("[host-agent] sandbox.delete %s: remove %s/%s.tar.zst failed: %v", sandboxID, tarDir, sandboxID, err)
		}
	}
	return nil
}

// ───────────────────────── Helpers ─────────────────────────

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

// Open one log file and return a single *os.File the caller can use for BOTH
// stdout and stderr. The caller owns the parent descriptor: after cmd.Start
// has duplicated it into the child, the parent copy should be closed
// immediately. Waiting does not close a caller-supplied *os.File.
func openLogShared(dir, name string) *os.File {
	f, _ := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644)
	return f
}

func postJSON(path string, body, out any) error {
	return postJSONTimeout(path, body, out, 30*time.Second)
}

// postInitialRegisterWithBootstrapFallback repairs one interrupted/reimaged
// host state: a stale persisted host key may 401 while the root-only installer
// still has a live one-time bootstrap htok_. Persisted credentials remain the
// first choice; only that initial register, only a typed HTTP 401/403, and only
// one exact-shape htok_ retry may use the fallback. The CP's bootstrap claim and
// anti-hijack transaction remains the authority for whether it succeeds.
//
// 403 IS PART OF THE SAME REPAIR, and it is the RE-HOME case. A key minted by
// control plane A can still resolve at control plane B — to a different host,
// or to nothing bound to this host id — and B answers 403 "host credential not
// authorized for this host id" rather than 401. Without this the agent retried
// that credential for ever: /register never succeeded, the host never appeared
// in B's fleet, and the only symptom anywhere was {"error":"no capacity"}.
// Handing B the operator's fresh bootstrap token is the supported way across,
// and B's own anti-hijack claim still decides whether the host may have the id.
func postInitialRegisterWithBootstrapFallback(body, out any) error {
	err := postJSON("/internal/hosts/register", body, out)
	if err == nil || !persistedHostKeyAtBoot || hostKey != "" {
		return err
	}
	if !isHTTPStatus(err, http.StatusUnauthorized) && !isHTTPStatus(err, http.StatusForbidden) {
		return err
	}
	bootstrap := initialRegisterBootstrapToken
	if bootstrap == "" {
		// Nothing to fall back to. Say what happened in the one line an
		// operator can act on rather than leaving a bare status=403.
		log.Printf("[host-agent] register refused this host's persisted credential (%v) — %s",
			err, hostCredentialRehomeAdvice(hostKeyMintedBy, cpURL))
		return err
	}
	log.Printf("[host-agent] register refused this host's persisted credential (%v); retrying once with the supplied bootstrap token", err)
	prior := adminToken
	adminToken = bootstrap
	retryErr := postJSON("/internal/hosts/register", body, out)
	// The bootstrap token is single-use and scoped only to this retry. Restore
	// the persisted credential on every outcome; register() installs the fresh
	// response ApiKey after a successful bootstrap claim.
	adminToken = prior
	if retryErr != nil {
		log.Printf("[host-agent] bootstrap retry also refused (%v) — %s", retryErr, hostCredentialRehomeAdvice(hostKeyMintedBy, cpURL))
	}
	return retryErr
}

// bearerToken is the Authorization bearer for every host→CP call, computed PER
// REQUEST so a key minted mid-process is used immediately. PT_HOST_KEY pins it
// (override); otherwise it tracks adminToken — the env token at boot, then the
// per-host api key the CP returns from bootstrap /register (adminToken=resp.ApiKey)
// and that loadHostKey re-adopts on restart. This is what lets a host authenticate
// as its own host id without manual key juggling.
func bearerToken() string {
	if hostKey != "" {
		return hostKey
	}
	return adminToken
}

type httpStatusError struct {
	status int
	body   string
	// retryAfter is the wait the answer asked for (Retry-After, or the
	// body's retry_after), when it asked for one.
	retryAfter time.Duration
}

func (e *httpStatusError) Error() string { return fmt.Sprintf("status=%d body=%s", e.status, e.body) }

// HTTPStatus lets packages that cannot name this type read the status.
func (e *httpStatusError) HTTPStatus() int { return e.status }

// RetryAfter is the wait the answer asked for, or 0.
func (e *httpStatusError) RetryAfter() time.Duration { return e.retryAfter }

func isHTTPStatus(err error, want int) bool {
	var statusErr *httpStatusError
	return errors.As(err, &statusErr) && statusErr.status == want
}

// postJSONClient is postJSONTimeout with a caller-supplied client, so the command poll
// can use a transport with its own ResponseHeaderTimeout without changing every other
// call site.
func postJSONClient(client *http.Client, path string, body, out any) error {
	return postJSONClientCtx(context.Background(), client, path, body, out)
}

// postJSONClientCtx is postJSONClient bound to ctx: cancelling ctx aborts the request,
// including a long poll the CP is still holding open.
func postJSONClientCtx(ctx context.Context, client *http.Client, path string, body, out any) error {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", cpURL+path, &buf)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer drainClose(resp.Body)
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(resp.Body)
		return &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// drainClose reads what is left of a response body before closing it: a
// connection goes back to the idle pool only once its body hit EOF, and a
// JSON decoder stops short of the trailing newline.
func drainClose(b io.ReadCloser) {
	_, _ = io.Copy(io.Discard, io.LimitReader(b, 64<<10))
	_ = b.Close()
}

// cpTransport carries the agent's plain requests to the control plane. The
// default transport keeps two idle connections per host, and command
// completions, heartbeats and volume calls all share this one host, so most
// requests dialled afresh and paid a TCP handshake: a full extra round trip
// to a control plane that is not next door.
var cpTransport = func() *http.Transport {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.MaxIdleConnsPerHost = 32
	// Below the CP's 60 s server idle timeout (limits.ts), so the agent drops
	// an idle connection before the CP does. Otherwise a POST reused at the
	// moment the CP closes it fails with a bare EOF.
	t.IdleConnTimeout = 30 * time.Second
	return withHTTP2Health(t)
}()

func postJSONTimeout(path string, body, out any, timeout time.Duration) error {
	return postJSONTimeoutCtx(context.Background(), path, body, out, timeout)
}

func postJSONTimeoutCtx(ctx context.Context, path string, body, out any, timeout time.Duration) error {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", cpURL+path, &buf)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+bearerToken())
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Transport: cpTransport, Timeout: timeout}).Do(req)
	if err != nil {
		return err
	}
	defer drainClose(resp.Body)
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(resp.Body)
		return &httpStatusError{status: resp.StatusCode, body: string(b)}
	}
	if out != nil {
		return json.NewDecoder(resp.Body).Decode(out)
	}
	return nil
}

// guestReadyTimeout — how long we'll wait for the in-VM agent on first boot.
// Defaults to 30 s; bumped via PT_GUEST_READY_TIMEOUT_S (parsed seconds) for
// heavy images like Kortix Suna (~13 GB ext4 rootfs, s6 service supervisor with
// 30+ start-up units; first cold boot takes 30–60 s). 30 (was 15) matches
// invm-agent's vsock-listen retry budget and covers a slow first boot when the
// host is still under load — e.g. right after host-install built cloud-hypervisor
// (96-core cargo build) the box is settling (KSM scan, page-cache) and the
// guest's virtio-vsock probe can briefly exceed 15 s. A genuinely dead guest
// still fails, just 15 s later.
func guestReadyTimeout() time.Duration {
	if v := os.Getenv("PT_GUEST_READY_TIMEOUT_S"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n < 600 {
			return time.Duration(n) * time.Second
		}
	}
	return 30 * time.Second
}

// guestPanicArg returns the kernel `panic=` cmdline token. Default panic=-1 so
// a panicked guest reboots instead of busy-spinning a vCPU forever (see the
// --cmdline comment in startVM). Override with PT_GUEST_PANIC (e.g. =0 to
// restore the historical loop-forever behaviour, or a positive N for
// reboot-after-N-seconds).
func guestPanicArg() string { return bootwatch.PanicArg(os.Getenv("PT_GUEST_PANIC")) }

// hostSSHUsable reports whether THIS host can ssh to a peer host-agent box,
// which is what the cross-host rsync transfer fallback needs. It is advertised
// on every heartbeat (`transferSsh`) so an operator sees a broken transport
// BEFORE a migration needs it, instead of discovering it inside an incident
// (2026-07-21: 684 identical "Permission denied (publickey)" failures hid the
// real cause).
//
// THE PROBE MUST LOOK LIKE AN RSYNC. host-agent runs as root and connects as
// root@<peer>; the peer's authorized_keys entry for the fleet migration key
// (host-install.sh step 5b → apply-migrate-rsync-guard.sh) is `restrict` plus a
// forced command (pt-migrate-rsync-guard) that permits ONLY `rsync --version`
// and a receiver-side `rsync --server … . <dir under the data root>`, and
// answers "pt-host-migrate: …" / exit 1 to anything else. This probe used to
// run `true`, which that forced command refuses — so from the day the key
// shipped, every probe was a false negative and every cross-host transfer was
// refused as "rsync unavailable on this fleet" while the transport itself
// worked. Prod 2026-09-15, node-1 → node-4: `ssh <peer> true` → "pt-host-migrate:
// rsync only"; `ssh <peer> rsync --version` → exit 0; `rsync --dry-run` to the
// same peer fine. The 2026-08-04 and 2026-08-17 "fleet does not permit ssh"
// diagnoses were this probe, not the fleet. `rsync --version` passes the forced
// command and also proves the peer has rsync at all — the other way a transfer
// can fail.
//
// Result is cached per target (60 s) so a burst of transfers costs one probe.
// BatchMode=yes guarantees it can never hang on a password prompt.
var (
	sshProbeMu    sync.Mutex
	sshProbeCache = map[string]sshProbeResult{}
)

type sshProbeResult struct {
	at  time.Time
	err error
}

func hostSSHUsable(target string) error {
	if target == "" {
		return fmt.Errorf("no target host")
	}
	sshProbeMu.Lock()
	if c, ok := sshProbeCache[target]; ok && time.Since(c.at) < 60*time.Second {
		sshProbeMu.Unlock()
		return c.err
	}
	sshProbeMu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ssh", sshProbeArgs(target)...).CombinedOutput()
	if err != nil {
		err = fmt.Errorf("ssh %s: %v: %s", target, err, strings.TrimSpace(string(out)))
	}
	sshProbeMu.Lock()
	sshProbeCache[target] = sshProbeResult{at: time.Now(), err: err}
	sshProbeMu.Unlock()
	return err
}

// sshProbeArgs is the exact ssh invocation hostSSHUsable runs. Kept apart so a
// test can pin the remote command: its first word has to be `rsync`, or the
// peer's rsync-only forced command refuses it and the fleet silently loses
// cross-host transfer again.
func sshProbeArgs(target string) []string {
	return []string{
		"-o", "BatchMode=yes", "-o", "ConnectTimeout=4",
		"-o", "StrictHostKeyChecking=accept-new",
		target, "rsync", "--version",
	}
}

// lastSSHProbe reports the most recent host→host ssh probe result, if any has
// been taken. `known=false` means this host has never had to attempt a
// cross-host transfer, so it has nothing honest to say — better than
// advertising a guess.
func lastSSHProbe() (ok bool, known bool) {
	sshProbeMu.Lock()
	defer sshProbeMu.Unlock()
	var newest time.Time
	for _, r := range sshProbeCache {
		if r.at.After(newest) {
			newest, ok, known = r.at, r.err == nil, true
		}
	}
	return ok, known
}

// Kernel log verbosity for the guest. Silent by default (printk to the UART is
// a measured 100ms+ of every boot); full output when PT_SERIAL_LOG=1 is set,
// because that is the flag an operator flips precisely to read the boot log.
// Returns a trailing space so it concatenates cleanly, or "" when verbose.
// PT_GUEST_CMDLINE_EXTRA: operator-supplied kernel parameters appended to
// every cold boot's command line, for measuring boot-time knobs on one host
// (e.g. "pci=lastbus=0 i8042.nokbd") without a rebuild per experiment. Empty
// in production; a value is a deliberate, per-host choice.
func guestCmdlineExtra() string {
	v := strings.TrimSpace(os.Getenv("PT_GUEST_CMDLINE_EXTRA"))
	if v == "" {
		return ""
	}
	return " " + v
}

// guestKernelCmdline is the kernel command line every cold boot gets.
// netCmdline is the pt_ip/pt_gw/pt_mask triple. See the --cmdline comment in
// startVM for why each token is there.
func guestKernelCmdline(netCmdline string, lim vmRateLimits) string {
	return "console=ttyS0 " + guestQuietArg() + "root=/dev/vda rw " + guestPanicArg() +
		" clocksource=kvm-clock" + guestAsyncPFArg() + guestInitcallBlacklist + " init=/sbin/pt-init " + netCmdline +
		guestSysctlArgs(lim) + guestCmdlineExtra()
}

// guestInitcallBlacklist skips two built-in initcalls that cost every cold
// boot time and serve nothing a sandbox has. Measured with initcall_debug on
// the rig (EPYC 4245P, 2 vCPU / 2 GB, Ubuntu 6.8.0-88): together 8 ms, and
// jent_mod_init alone 9.7 ms at 4 vCPU / 8 GB.
//
//   - jent_mod_init registers jitterentropy_rng after a ~6.5 ms self-test. Its
//     only user is the crypto API's DRBG seed, and outside FIPS mode the DRBG
//     seeds without it ("DRBG: Continuing without Jitter RNG"). The kernel
//     CRNG behind getrandom and /dev/random does not use it.
//   - hid_bpf_init sets up HID-BPF (~1.5 ms). A guest has no HID devices.
//
// A name the booted kernel lacks is ignored. Only cold boots read this: a VM
// restored from a memory snapshot keeps the kernel state it was saved with.
const guestInitcallBlacklist = " initcall_blacklist=jent_mod_init,hid_bpf_init"

// guestAsyncPFArg turns off KVM asynchronous page faults inside the guest
// (" no-kvmapf"). PT_GUEST_KVMAPF=1 leaves them on.
//
// WHY. A VM restored with memory_restore_mode=ondemand has its guest RAM
// registered with userfaultfd; CH's uffd-handler thread fills pages as they are
// touched. With async PF on, a vCPU fault on a missing page is handed to a KVM
// kernel worker (async_pf_execute -> get_user_pages_remote -> handle_userfault)
// and the guest schedules something else. That worker sleeps uninterruptibly
// until the handler serves the page. If the VM is killed in that window the
// handler is gone, the worker never returns, and the hypervisor's own exit
// waits on it: every CH thread in exit_mm, uffd-handler in
// userfaultfd_release, unkillable until a reboot. Every reader of that
// process's /proc/<pid>/cmdline (ps, pgrep, needrestart, host-agent) then
// blocks too. Prod 2026-10-19: one such process on each of 51.158.248.121,
// .124, .125 and .126, with kworkers parked in handle_userfault via
// async_pf_execute, and the host roll gate failing on all four.
//
// With no-kvmapf the guest never enables MSR_KVM_ASYNC_PF_EN, so KVM resolves
// a fault on the vCPU thread itself, which a SIGKILL can interrupt. The cost is
// that a vCPU waits for its own page instead of running another guest task
// meanwhile. On a host-local, mostly page-cache-warm image that wait is short.
//
// The fleet guest kernel honours it: the staged vmlinux is Ubuntu
// 6.8.0-88-generic (byte-identical to the host's /boot/vmlinuz), built with
// CONFIG_KVM_GUEST=y, and arch/x86/kernel/kvm.c registers
// early_param("no-kvmapf", parse_no_kvmapf), which clears kvmapf before
// kvm_guest_cpu_init() writes the MSR.
//
// ONLY COLD BOOTS. A VM restored from a snapshot never re-reads its command
// line: the MSR_KVM_ASYNC_PF_EN value comes back from the snapshot. Every
// stop-snapshot or template taken from a guest booted before this change keeps
// async PF on through any number of stop/resume cycles, until that sandbox
// next cold-boots. killCHAndWait's prefault wait (chkill_prefault.go) is what
// covers those VMs.
func guestAsyncPFArg() string {
	if strings.TrimSpace(os.Getenv("PT_GUEST_KVMAPF")) == "1" {
		return ""
	}
	return " no-kvmapf"
}

func guestQuietArg() string {
	if os.Getenv("PT_SERIAL_LOG") == "1" {
		return ""
	}
	return "quiet loglevel=1 "
}

// A kernel that can't exec PID 1 panics with e.g.
//
//	Kernel panic - not syncing: Requested init /sbin/pt-init failed (error -2).
//
// error -2 = ENOENT: the init named in our boot cmdline is missing from the
// rootfs (or its dynamic loader is) — the exact signature of the dnah→pt init
// rename shipping a stale template. Without this, that panic masquerades as the
// generic "in-VM agent didn't respond", which took a full manual-boot
// investigation to diagnose.
var reInitPanic = regexp.MustCompile(`Requested init (\S+) failed \(([^)]*)\)`)

// diagnoseGuestBootFailure inspects a failed guest's serial console (present only
// when PT_SERIAL_LOG=1) for a kernel-panic-at-init and returns a precise,
// actionable errMsg, or "" if the console is absent or shows no such panic (in
// which case the caller keeps the generic message). Best-effort, never blocks.
func diagnoseGuestBootFailure(jailDir string) string {
	if jailDir == "" {
		return ""
	}
	b, err := os.ReadFile(filepath.Join(jailDir, "console.log"))
	if err != nil || len(b) == 0 {
		return ""
	}
	s := string(b)
	if m := reInitPanic.FindStringSubmatch(s); m != nil {
		return fmt.Sprintf("guest kernel-panicked: cannot exec init %s (%s) — the template rootfs is missing that init or its dynamic loader; rebuild the template", m[1], strings.TrimSpace(m[2]))
	}
	if i := strings.Index(s, "Kernel panic"); i >= 0 {
		line := s[i:]
		if j := strings.IndexByte(line, '\n'); j >= 0 {
			line = line[:j]
		}
		return "guest " + strings.TrimSpace(line) + " — check the template rootfs"
	}
	return ""
}

// bootGrace is how long a boot may stay silent before the watchdog reaps it. A
// boot with GPUs gets, on top, what it may spend pinning RAM (gpuReadyTimeout),
// also over PT_BOOT_GRACE_S: a valid 256 GiB one can take longer than the rest.
func bootGrace(gpus, ramMb int) time.Duration {
	return bootwatch.Grace(os.Getenv("PT_BOOT_GRACE_S"), guestReadyTimeout()) + gpuReadyTimeout(gpus, ramMb) - guestReadyTimeout()
}

// --- Boot-readiness watchdog (crashed-sandbox detection) --------------------
//
// Mirrors a Kubernetes startupProbe handing off to a livenessProbe: probe the
// in-VM agent until it answers once (the guest booted → hand off to the 30s
// heartbeat liveness probe and stop watching) or until bootGrace elapses with
// no answer EVER (the guest never booted → kill it + publish failed-start).
//
// Why "never answered once" is a safe kill signal (and mid-life ping-failure is
// NOT — see the heartbeat probe's "NEVER used to flip state" note): a healthy
// cold boot answers in 1-3s, and any boot slower than guestReadyTimeout (15s)
// is already rejected by the create gate, so a box silent at 90s is
// unambiguously dead. This is immune to the false-positive class that makes
// killing-on-missed-ping dangerous — a busy-but-alive guest still answers; this
// fires only when the guest NEVER did. Even so, PT_BOOT_WATCHDOG defaults to
// "mark" (detect + log, do not kill) so the first rollout cannot kill anything;
// flip to "kill" once the logs confirm it only fires on genuinely dead boots.
//
// The decision logic (Tick/Grace/Interval/ParseMode) lives in internal/bootwatch
// so it is unit-tested independently of this Linux-only package; this function
// is the thin I/O shell (probe vsock, sleep, kill). `epoch` is the boot id this
// watchdog belongs to — it acts only while vms[id].epoch still matches, so a
// stop→start / resize that reused the slot retires this watchdog (tracked=false)
// instead of letting it reap the healthy replacement.
func bootWatchdog(sandboxID string, epoch uint64, grace time.Duration) {
	mode := bootwatch.ParseMode(os.Getenv("PT_BOOT_WATCHDOG"))
	if mode == bootwatch.ModeOff {
		return
	}
	interval := bootwatch.Interval(os.Getenv("PT_BOOT_PROBE_S"))
	deadline := time.Now().Add(grace)
	for {
		time.Sleep(interval)

		// Snapshot this boot's state under the lock: is it still the current
		// occupant (presence + epoch), and has it ever answered a probe? A slot
		// reused by a later boot reports tracked=false → ActStop. A box that ever
		// came up (incl. one now paused/snapshotted) reports everReady=true →
		// ActHandoff. Only probe vsock when it's still our boot and not yet ready.
		vmsMu.Lock()
		v, present := vms[sandboxID]
		tracked := present && v.epoch == epoch
		everReady := tracked && v.bootReady
		vmsMu.Unlock()

		alive := false
		if tracked && !everReady {
			if alive, _, _, _ = guestProbe(sandboxID); alive {
				markBootReady(sandboxID)
			}
		}

		switch bootwatch.Tick(mode, tracked, everReady, alive, time.Now().After(deadline)) {
		case bootwatch.ActWait:
			continue
		case bootwatch.ActStop, bootwatch.ActHandoff:
			return // gone/replaced, or booted OK and handed off to the heartbeat probe
		case bootwatch.ActReapMark:
			log.Printf("[boot-watchdog] %s WOULD be reaped (PT_BOOT_WATCHDOG=mark): in-VM agent never responded within %s of boot", sandboxID, grace)
			return
		case bootwatch.ActReapKill:
			// Re-verify under the lock immediately before the destructive call:
			// the slot must still hold OUR boot and still be never-ready. Closes
			// the gap between the decision above and stopVM (which tears down by
			// key), so we can't kill a replacement that appeared in between.
			vmsMu.Lock()
			v2, ok2 := vms[sandboxID]
			stillOurs := ok2 && v2.epoch == epoch && !v2.bootReady
			vmsMu.Unlock()
			if !stillOurs {
				return
			}
			msg := fmt.Sprintf("boot-watchdog: in-VM agent never responded within %s of boot — the guest most likely kernel-panicked at init (corrupt rootfs: e.g. /bin, /sbin/pt-init, or the dynamic loader was deleted)", grace)
			log.Printf("[boot-watchdog] %s: %s — killing VM", sandboxID, msg)
			stopVM(sandboxID) // kills the (possibly CPU-pinning) CH + frees TAP/IP/GPU
			publishSandboxFailed(sandboxID, msg)
			return
		}
	}
}

// markBootReady records that the in-VM agent just answered a probe for the
// sandbox's CURRENT boot, making it watchdog-exempt. Callers (boot watchdog,
// create-time readiness gate, heartbeat liveness probe) all invoke this right
// after a fresh successful probe of the current occupant, so marking the
// current entry is always correct without an epoch check — any one success is
// enough to exempt the box.
func markBootReady(sandboxID string) {
	becameReady := false
	vmsMu.Lock()
	if v, ok := vms[sandboxID]; ok {
		becameReady = !v.bootReady
		v.bootReady = true
	}
	vmsMu.Unlock()
	if becameReady {
		// Recovery/resume can apply policy before the recovered guest has
		// answered. Finish that deferred public-trust install after readiness;
		// secretsHealthy keeps the lease fail-closed while caPending is true.
		go syncGuestCA(sandboxID)
		go applyGuestBaseline(sandboxID) // guest_baseline.go
	}
}

// publishSandboxFailed reports a failed-start (with a custom diagnostic) to the
// control plane via the commands/complete side-channel, so the CP releases
// capacity and the user sees the reason on /sandboxes/:id.
//
// The commandId MUST keep the "synthetic-death-" prefix: that is what routes it
// through the CP's idempotent fast-path (apps/api hosts.ts), which applies the
// failed-start transition immediately (even from a 'running' row) and releases
// capacity. Any other prefix has no host_commands row to finalize, so the CP's
// generic 0-rows-finalized guard SILENTLY DROPS the state update and the row
// only converges later via the slow reconciler — the ~30-60s lag we observed.
func publishSandboxFailed(sandboxID, errMsg string) {
	if isWarmBuilder(sandboxID) || isBuildVM(sandboxID) { // snapshot_warm.go, build_vm.go: no control plane knows it
		return
	}
	body := map[string]any{
		"commandId":    fmt.Sprintf("synthetic-death-%s", sandboxID),
		"status":       "failed",
		"errorMessage": errMsg,
		"sandboxStateUpdate": map[string]any{
			"sandboxId":    sandboxID,
			"state":        "failed-start",
			"errorMessage": errMsg,
		},
	}
	_ = postJSON(fmt.Sprintf("/internal/hosts/%s/commands/complete", hostID), body, nil)
}

// readCPUUsedAndStealPct returns the host's (user+system+irq+softirq+steal, guests
// counted once, niced background work and iowait counted as free; see
// parseCPUStatLine) CPU% over the interval since the previous call, plus load1. Used by the
// heartbeat so the CP can alert on actual saturation rather than just
// declared-vCPU sum (cpu_allocated, which says nothing about whether
// customers are actually using their tickets).
//
// First call after primeCPUStat() returns ok=false (no delta yet).
var (
	prevCPUTotal int64
	prevCPUIdle  int64
	prevCPUSteal int64
)

func primeCPUStat() {
	if total, idle, steal, ok := readCPUStat(); ok {
		prevCPUTotal = total
		prevCPUIdle = idle
		prevCPUSteal = steal
	}
}

// readCPUUsedAndStealPct returns non-idle CPU% (incl. steal) + steal-only %
// + load1 over the interval since the last call. MUST be called by exactly
// ONE goroutine — it mutates prevCPU* globals. The heartbeatLoop is the
// sole owner. Other consumers (warmer throttle) read latestCPUUsedPct
// instead.
//
// Why one owner: the function computes a per-call delta on /proc/stat
// cumulative counters. Multiple callers racing on the same prev state
// produced random sub-second windows ("CPU 99% on host A, then 5% next
// reading"), because each readCPUUsedAndStealPct call clobbers prev so the next
// caller's delta covers an unpredictable interval. Symptom: dashboard
// shows cpu_real bouncing between high and low values on the same host
// even when load is steady. Industry-standard fix: one canonical sampler
// at a fixed cadence, atomic-broadcast the latest value to other
// consumers.
var atomicCPUUsedPct atomic.Int64 // stored as percent × 100 to keep 2 decimals

// readCPUUsedAndStealPctOwned is heartbeatLoop's caller. After computing
// the new value it atomically publishes used% to atomicCPUUsedPct so the
// warmer's throttle callback can read it without touching /proc/stat.
func readCPUUsedAndStealPct() (used float64, steal float64, loadAvg float64, ok bool) {
	total, idle, stealNow, gotStat := readCPUStat()
	if !gotStat || prevCPUTotal == 0 {
		// Prime call — establish baseline, return not-ok.
		prevCPUTotal, prevCPUIdle, prevCPUSteal = total, idle, stealNow
		return 0, 0, 0, false
	}
	dt := total - prevCPUTotal
	di := idle - prevCPUIdle
	ds := stealNow - prevCPUSteal
	prevCPUTotal, prevCPUIdle, prevCPUSteal = total, idle, stealNow
	if dt <= 0 {
		return 0, 0, 0, false
	}
	used = 100.0 * float64(dt-di) / float64(dt)
	steal = 100.0 * float64(ds) / float64(dt)
	atomicCPUUsedPct.Store(int64(used * 100))
	if b, err := os.ReadFile("/proc/loadavg"); err == nil {
		fmt.Sscanf(string(b), "%f", &loadAvg)
	}
	return used, steal, loadAvg, true
}

// readIOPressure returns /proc/pressure/io's "some avg10" — the share of the
// last 10 seconds in which AT LEAST ONE task was stalled waiting on I/O.
// ok=false when PSI is unavailable (kernel built without CONFIG_PSI, non-Linux
// dev box), and the caller then omits the field entirely rather than sending 0:
// a missing metric must read as UNKNOWN on the CP, never as a healthy host.
//
// WHY (prod ams-1, 2026-08-13 14:27 UTC): the CP cordoned this host as "can't
// boot guests". Its own boot test had passed at 14:16 in 897 ms, and all four
// boots the CP called wedged went on to finish 'done' (602 s, 359 s, 823 s,
// 1068 s — measured from host_commands). What the host could not finish were
// reflink clones: every wedged sandbox sat in D state inside
// `cp --reflink=always`, one backup clone took 735,196 ms, and a CAS
// materialize of 4096 chunks took 12m15s. FICLONE moves NO data (a live clone's
// read_bytes stayed 0); its cost is kernel metadata work, so it saturates the
// device queue while burning almost no user CPU — which is exactly why every
// signal the heartbeat already carried said the host was fine: cpu_used_pct
// 7.4%, and load1 75.88 against a refuse threshold of 1.5 × 240 threads. PSI
// was the only number that named the state: some avg10 32.11.
//
// One number, published like cpu_used_pct, so the reason can be NAMED next time
// instead of inferred. Nothing gates placement on it yet — a metric that is not
// yet on every host in the fleet must not be able to refuse work.
func readIOPressure() (float64, bool) {
	return readPressureSomeAvg10("io")
}

// Overridden by tests to exercise kernels without PSI and captured pressure
// values without depending on the machine running the test.
var pressureDir = "/proc/pressure"

func readPressureSomeAvg10(resource string) (float64, bool) {
	b, err := os.ReadFile(filepath.Join(pressureDir, resource))
	if err != nil {
		return 0, false
	}
	return parseIOPressureSome(string(b))
}

// bootPressureFields captures the host state at the start of one readiness
// wait. Prod's 60 one-attempt creates had waitGuestReady p50 4,883 ms versus
// 1,207 ms normally, spread across all five hosts and the same templates.
// Same-host concurrency and backups were lower/flat, while measured snapshot
// churn added only 36 ms on the twin. PSI and the instantaneous overcommit
// occupancy are the missing evidence; sampling them per boot lets the next
// slow wait be attributed without changing boot behaviour.
func bootPressureFields(vcpuTotal int) string {
	fields := make([]string, 0, 5)
	for _, p := range []struct {
		resource string
		field    string
	}{
		{"cpu", "psiCpuSomeAvg10"},
		{"io", "psiIoSomeAvg10"},
		{"memory", "psiMemorySomeAvg10"},
	} {
		if avg10, ok := readPressureSomeAvg10(p.resource); ok {
			fields = append(fields, fmt.Sprintf("%s=%.2f", p.field, avg10))
		}
	}
	vmsMu.Lock()
	running, allocated := len(vms), 0
	for _, v := range vms {
		if v != nil {
			allocated += v.cpu
		}
	}
	vmsMu.Unlock()
	fields = append(fields, fmt.Sprintf("runningVMs=%d", running), fmt.Sprintf("vcpus=%d/%d", allocated, vcpuTotal))
	return strings.Join(fields, " ")
}

func logWaitGuestReadyPerf(sandboxID string, ready, total time.Duration, attempt, attempts int, pressure string) {
	// Keep the existing k=Nms line byte-for-byte parseable. Pressure belongs on
	// its own line so collectors using that regex do not mistake a PSI value or
	// VM count for another duration.
	log.Printf("[perf] %s waitGuestReady=%dms total=%dms (attempt %d/%d)", sandboxID, ready.Milliseconds(), total.Milliseconds(), attempt, attempts)
	log.Printf("[perf] %s boot-pressure attempt=%d/%d %s", sandboxID, attempt, attempts, pressure)
}

// parseIOPressureSome pulls avg10 off the `some` line. Split out from the file
// read so the format is provable without a Linux kernel underneath.
//
//	some avg10=32.11 avg60=25.02 avg300=12.44 total=1055923118
//	full avg10=16.25 avg60=12.11 avg300=6.02  total=498115501
//
// We ship `some`, not `full`: `some` counts any task stalled on I/O, `full`
// only the windows where NOTHING could run. On ams-1 they read 32.11 and 16.25
// in the same sample — `some` is the sensitive one, and it is what the CP wants
// when the question is "is this box's disk the reason work stopped finishing".
func parseIOPressureSome(s string) (float64, bool) {
	for _, line := range strings.Split(s, "\n") {
		if !strings.HasPrefix(line, "some ") {
			continue
		}
		for _, f := range strings.Fields(line) {
			v, ok := strings.CutPrefix(f, "avg10=")
			if !ok {
				continue
			}
			pct, err := strconv.ParseFloat(v, 64)
			// Out-of-range is garbage, not a reading: the CP's Zod bound is
			// 0..100 and would reject the whole heartbeat body, dropping every
			// OTHER field on the beat with it.
			if err != nil || pct < 0 || pct > 100 {
				return 0, false
			}
			return pct, true
		}
	}
	return 0, false
}

// latestCPUUsedPct is the lock-free read for non-owner consumers (warmer
// throttle, snapshot pacing, …). Returns the most recently sampled
// cpu_used_pct, or 0 before the first heartbeat tick completes.
func latestCPUUsedPct() float64 {
	return float64(atomicCPUUsedPct.Load()) / 100.0
}

// readMemUsedPct is the RAM analogue of readCPUUsedAndStealPct, and it exists
// because RAM is the one resource with an accounting ratio and NO measured
// backstop. CPU has both (overcommit.cpu_alloc_ratio for the promises,
// overcommit.host_cpu_refuse_pct for reality) and so does disk; RAM has only
// ramAllocRatio(). That asymmetry is why the ratio can't safely be raised —
// past it, nothing is watching. Measured on prod 2026-08-13: every host carries
// ram_total_mb 386303, so the ratio's ceiling is 386303 × 0.8 = 309042 MB of
// PROMISES; the fleet had sold 26.5-33.4% of that while really using 10.8-15.9%
// of its RAM. The gap between those two numbers is what nothing could see.
// Nothing here changes placement; it only makes the real number exist.
//
// (MemTotal - MemAvailable) / MemTotal, and the choice of MemAvailable is the
// whole point. The retired per-sandbox mem_used_mb was wrong for counting page
// cache as used (cgroup memory.current — see cgroupResStatsFor, 209% of a 2 GiB
// box under plain `dd`); page cache is reclaimable and MemAvailable already
// excludes it. Both numbers below come from real captured /proc/meminfo (see
// memusedpct_test.go, captured 2026-08-13): on ams-1 this formula reads 15.9%
// where a MemFree-based one reads 66.1%, and on ams-2, which was carrying
// 300 GiB of page cache, it reads 13.8% where MemFree reads 87.8% — a hair
// under the 90 refuse, on a host with 325 GiB genuinely available. Publish the
// MemFree number behind a refuse threshold and a healthy fleet stops taking
// work. Guest RAM does NOT hide in the cache term: it is Shmem (shared=on
// memfd) and MemAvailable excludes Shmem, so a guest's touched pages count as
// used exactly as they should.
//
// Overridden by tests so the unreadable-/proc case can be exercised for real
// rather than asserted about. Not an env knob and not configurable at runtime.
var meminfoPath = "/proc/meminfo"

func readMemUsedPct() (float64, bool) {
	b, err := os.ReadFile(meminfoPath)
	if err != nil {
		return 0, false
	}
	return memUsedPctFrom(string(b))
}

// memUsedPctFrom is split out so the formula is testable against captured
// /proc/meminfo text instead of whatever the machine running the test has.
//
// Returns ok=false — the caller then OMITS the field rather than sending 0 —
// when the file is unreadable or lacks MemAvailable. BE PRECISE ABOUT WHAT THAT
// BUYS TODAY, BECAUSE IT IS LESS THAN IT LOOKS: the CP's clause is
// COALESCE((metadata->>'mem_used_pct')::float, 0) < refuse, so an omitted field
// and a reported 0 place IDENTICALLY. This is NOT a fail-closed handshake and
// must not be read as one. The CP fails OPEN on purpose — it ships before the
// agents roll, so on day one every host omits the field and a fail-closed
// default would refuse the whole fleet (verified 2026-08-13: mem_used_pct is
// NULL on all three prod hosts). Omitting is future-proofing: it keeps
// "unmeasurable" distinguishable from "empty" in the row, so the CP can be
// flipped to fail-closed later — the way cpu_used_pct already is — without the
// agent having to change too.
func memUsedPctFrom(meminfo string) (float64, bool) {
	var total, avail int64
	haveAvail := false
	for _, line := range strings.Split(meminfo, "\n") {
		switch {
		case strings.HasPrefix(line, "MemTotal:"):
			fmt.Sscanf(line, "MemTotal: %d kB", &total)
		case strings.HasPrefix(line, "MemAvailable:"):
			// Presence tracked separately from the value: a genuinely exhausted
			// host reports MemAvailable: 0, and treating that as "missing" would
			// drop the metric at the exact moment it matters most.
			if n, _ := fmt.Sscanf(line, "MemAvailable: %d kB", &avail); n == 1 {
				haveAvail = true
			}
		}
	}
	// No MemAvailable means a kernel older than 3.14. Approximating it from
	// MemFree is precisely the bug this metric exists to avoid, so report
	// nothing rather than a number we'd have to caveat.
	if total <= 0 || !haveAvail {
		return 0, false
	}
	pct := 100.0 * float64(total-avail) / float64(total)
	// The CP's heartbeat schema bounds this to [0,100] and rejects the WHOLE
	// beat outside it, so an out-of-range reading would cost us the host's
	// entire heartbeat — ownedSandboxes and all — not just this one field.
	if pct < 0 {
		pct = 0
	}
	if pct > 100 {
		pct = 100
	}
	return pct, true
}

// vmSliceCgroupDir is pt-vms.slice in the cgroup v2 tree (systemd nests the dashed
// name under pt.slice; cgroupResStatsFor uses the same base). Overridden by tests.
var vmSliceCgroupDir = "/sys/fs/cgroup/pt.slice/pt-vms.slice"

func readVMSliceMemPct() (float64, bool) {
	stat, err := os.ReadFile(filepath.Join(vmSliceCgroupDir, "memory.stat"))
	if err != nil {
		return 0, false
	}
	high, err := os.ReadFile(filepath.Join(vmSliceCgroupDir, "memory.high"))
	if err != nil {
		return 0, false
	}
	return vmSliceMemPctFrom(string(stat), string(high))
}

// vmSliceMemPctFrom is the slice's NON-RECLAIMABLE memory, anon + shmem, as a % of
// its memory.high. Guest RAM is a shared memfd, so it is shmem; the slice's page
// cache (100+ GB on prod hosts) is reclaimed first under MemoryHigh and is left out,
// for the same reason mem_used_pct uses MemAvailable rather than MemFree. Measured on
// prod 2026-10-17: guest shmem 54-122 GB per host against a 309 GB memory.high.
//
// ok=false (the caller omits the field, the CP fails open) when either file is
// unreadable, memory.high is "max" (no slice limit: nothing to compare against), or
// memory.stat lacks anon/shmem. Values above 100 are real (the slice is over
// MemoryHigh, tenants throttled) and are sent; the CP's schema bounds the field to
// [0,1000] and rejects the whole beat outside it, so clamp there.
func vmSliceMemPctFrom(stat, high string) (float64, bool) {
	h := strings.TrimSpace(high)
	if h == "" || h == "max" {
		return 0, false
	}
	limit, err := strconv.ParseInt(h, 10, 64)
	if err != nil || limit <= 0 {
		return 0, false
	}
	var anon, shmem int64
	haveAnon, haveShmem := false, false
	for _, line := range strings.Split(stat, "\n") {
		f := strings.Fields(line)
		if len(f) != 2 {
			continue
		}
		v, err := strconv.ParseInt(f[1], 10, 64)
		if err != nil {
			continue
		}
		switch f[0] {
		case "anon":
			anon, haveAnon = v, true
		case "shmem":
			shmem, haveShmem = v, true
		}
	}
	if !haveAnon || !haveShmem {
		return 0, false
	}
	pct := 100.0 * float64(anon+shmem) / float64(limit)
	if pct < 0 {
		pct = 0
	}
	if pct > 1000 {
		pct = 1000
	}
	return float64(int64(pct*10+0.5)) / 10, true
}

// cgroupResStatsFor reads a VM's cgroup v2 cpu.stat (usage_usec) and
// memory.current. The scope dir is pt-vm-<sandboxId>-<nanos>.scope under
// pt.slice/pt-vms.slice (see cgroup.go); we glob by the sandboxId prefix
// since the nanosecond suffix isn't tracked in the heartbeat loop. Returns
// ok=false if the VM has no live scope (stopped / never started) or the files
// are unreadable — the caller just omits it from the heartbeat.
// memLimitBytes is memory.max for the same scope — the cgroup's own ceiling
// (cgroup.go: ram_mb*2 + 256 MiB). It ships alongside memory.current so the CP
// can publish a denominator from the SAME accounting domain as the numerator.
// Without it, `mem_used_mb` (host cgroup, page cache included) was published
// next to `mem_total_mb` (the sandbox's spec RAM), and a disk-heavy guest drove
// the pair past 100% — 209% measured on a 2 GiB box with plain `dd`, no nested
// KVM required. memory.current can never exceed memory.max: the kernel throttles
// at memory.high and OOM-kills at memory.max, so this ratio is bounded by the
// kernel rather than by convention.
func cgroupResStatsFor(sandboxID string) (cpuUsageUsec int64, memCurrentBytes int64, memLimitBytes int64, ok bool) {
	base := os.Getenv("PT_VM_CGROUP_BASE")
	if base == "" {
		base = "/sys/fs/cgroup/pt.slice/pt-vms.slice"
	}
	matches, _ := filepath.Glob(base + "/pt-vm-" + sandboxID + "-*.scope")
	if len(matches) == 0 {
		return 0, 0, 0, false
	}
	dir := matches[0]
	cpuB, err := os.ReadFile(dir + "/cpu.stat")
	if err != nil {
		return 0, 0, 0, false
	}
	for _, line := range strings.Split(string(cpuB), "\n") {
		if strings.HasPrefix(line, "usage_usec ") {
			if v, e := strconv.ParseInt(strings.TrimSpace(line[len("usage_usec "):]), 10, 64); e == nil {
				cpuUsageUsec = v
			}
			break
		}
	}
	if memB, err := os.ReadFile(dir + "/memory.current"); err == nil {
		if v, e := strconv.ParseInt(strings.TrimSpace(string(memB)), 10, 64); e == nil {
			memCurrentBytes = v
		}
	}
	// memory.max reads literally "max" when no limit is set (cgroup.go always
	// sets one, but a hand-started VM or a future codepath might not). Leave it
	// 0 in that case — the CP treats 0 as "unknown" and simply omits the field
	// rather than publishing a denominator it cannot justify.
	if limB, err := os.ReadFile(dir + "/memory.max"); err == nil {
		if v, e := strconv.ParseInt(strings.TrimSpace(string(limB)), 10, 64); e == nil {
			memLimitBytes = v
		}
	}
	return cpuUsageUsec, memCurrentBytes, memLimitBytes, true
}

func readCPUStat() (total, idle, steal int64, ok bool) {
	b, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0, 0, 0, false
	}
	return parseCPUStatLine(strings.SplitN(string(b), "\n", 2)[0])
}

// parseCPUStatLine reads the aggregate line of /proc/stat,
//
//	cpu  user nice system idle iowait irq softirq steal guest guest_nice
//
// and returns the clock ticks the host had (total), the ticks it could have
// given a new guest (idle), and steal. cpu_used_pct = (Δtotal − Δidle) / Δtotal
// is what the CP's cpu_saturated refuse line (85%) and a resident /start read.
//
// Three columns are NOT busy-for-placement, and each was counted as busy:
//
//   - iowait: the CPU was free to run anything. On this kernel line a thread
//     parked in io_uring_enter with requests outstanding counts as iowait:
//     every volume device's server queues sit there, so one mount read as 66%
//     busy on an idle 6-core host and the scheduler refused it as cpu_saturated.
//   - guest, guest_nice: the kernel ALREADY adds guest time to user / nice
//     (account_guest_time), so summing all ten columns counted every vCPU tick
//     twice, in the denominator and the numerator. A prod host with 26.9% of
//     its CPU busy, 15.8 points of it guests, reported 36.9% (2026-10-18), and a
//     host at ~77% real with most of it guest time crosses 85% and is refused.
//   - nice minus guest_nice: work this agent deliberately runs at nice 19
//     (backup tar|zstd, restore extract, low-priority builds) so it yields to
//     guests. Counting it as saturation turned a job designed not to starve VMs
//     into a placement outage: on the load lane's 8-core hosts the 4 in-flight
//     continuous backups kept the hosts over 85% for 275–290 s of a 15-minute
//     resume storm, against 35–55 s without them, and other tenants' starts,
//     forks and creates got 503 "host saturated" / "no capacity: cpu_saturated"
//     while VMs used ~3% of the host (2026-10-18 Load Lab nightly rerun). A
//     niced vCPU (guest_nice) is still a guest and still counts as busy.
func parseCPUStatLine(line string) (total, idle, steal int64, ok bool) {
	fields := strings.Fields(line)
	if len(fields) < 5 || fields[0] != "cpu" {
		return 0, 0, 0, false
	}
	var col [11]int64 // 1-indexed: col[1] user … col[10] guest_nice; absent columns stay 0
	for i := 1; i < len(fields) && i <= 10; i++ {
		v, err := strconv.ParseInt(fields[i], 10, 64)
		if err != nil {
			return 0, 0, 0, false
		}
		col[i] = v
	}
	for i := 1; i <= 8; i++ { // user..steal; guest and guest_nice are inside user and nice
		total += col[i]
	}
	background := col[2] - col[10] // nice outside guests
	if background < 0 {
		background = 0
	}
	idle = col[4] + col[5] + background
	return total, idle, col[8], true
}

func hostVCPUTotal() int {
	b, _ := os.ReadFile("/proc/cpuinfo")
	cpu := strings.Count(string(b), "processor\t:")
	// CPU overcommit: how many vCPUs we sell per physical core. 20× was sized
	// for sandboxes that sit idle waiting on LLM responses (~5% real per
	// sandbox). Production Kortix agents run ~18% real per sandbox (opencode
	// + browser + repo ops), and at 20× the host pins at 100% real CPU with
	// only 25% of the sold capacity allocated. 5× matches observed reality
	// with a small safety margin — combined with the per-VM CPUQuota cap
	// in cgroup.go this keeps the noisy-neighbor blast radius bounded.
	// Override with PT_CPU_OVERCOMMIT=N — 1 disables.
	oc := os.Getenv("PT_CPU_OVERCOMMIT")
	overcommit := 5
	if oc != "" {
		if n, err := strconv.Atoi(oc); err == nil && n >= 1 {
			overcommit = n
		}
	}
	return cpu * overcommit
}

// bootVCPUTotal is hostVCPUTotal read once. The boot path samples it on every
// attempt, and neither /proc/cpuinfo nor PT_CPU_OVERCOMMIT changes while the
// agent runs.
var bootVCPUTotal = sync.OnceValue(hostVCPUTotal)

func hostCapacity() (cpu, ramMb, diskGb int) {
	// Simple: parse /proc/cpuinfo + /proc/meminfo + df
	cpu = hostVCPUTotal()
	ramMb = func() int {
		b, _ := os.ReadFile("/proc/meminfo")
		for _, line := range strings.Split(string(b), "\n") {
			if strings.HasPrefix(line, "MemTotal:") {
				var kb int
				fmt.Sscanf(line, "MemTotal: %d kB", &kb)
				return kb / 1024
			}
		}
		return 0
	}()
	// THE DISK'S SIZE, NOT ITS FREE SPACE. This read df's AVAILABLE-space column from the
	// day it was written, so hosts.disk_total_gb - the ceiling the scheduler's
	// `disk_total_gb - disk_allocated_gb >= disk_gb` predicate places against -
	// was whatever happened to be free when the agent last started. Each
	// restart on a fuller disk lowered the ceiling. Prod 2026-09-15 20:47 UTC:
	// node-1 registered 1,165 GB on a 6,940 GB data disk, had 1,162 GB of live
	// sandboxes allocated, and refused every 20 GB create - 117 in fifteen
	// minutes - with 1.4 TB actually free. Real fill is guarded elsewhere (the
	// live-disk gate and the predictive over-commit guard both read the
	// measured diskUsage from the heartbeat); this number is the disk.
	out, _ := exec.Command("sh", "-c", "df -BG --output=size /var/platinum/data 2>/dev/null | tail -1 | tr -d 'G '").Output()
	fmt.Sscanf(string(bytes.TrimSpace(out)), "%d", &diskGb)
	return
}

func detectPublicIP() string {
	// Plain-text IP endpoint
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Get("https://api.ipify.org")
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	ip := strings.TrimSpace(string(b))
	if net.ParseIP(ip) != nil {
		return ip
	}
	return ""
}

// sandboxDeleteDeferral is the sandbox.delete refusal while another command is
// executing on the sandbox. The "deferred: another command is still executing"
// wording is the benign-retry classifier on both sides (buildfault.go,
// buildRetry.ts); keep it.
func sandboxDeleteDeferral(sandboxID string) string {
	return fmt.Sprintf("sandbox.delete deferred: another command is still executing on %s "+
		"— refusing to remove its on-disk state underneath a live operation", sandboxID)
}

// snapshotStartCompletionResult is the sandbox.start completion result. Next to
// ok/ip it reports which capture the guest was resumed from, so the control
// plane can tell a legitimately newer local capture from a resume of the wrong
// stop epoch. The fields are free-form result JSON: an older control plane
// stores them opaquely. Empty values are omitted (an AlreadyRunning start
// makes no identity claim).
func snapshotStartCompletionResult(lifecycle snapshotStartLifecycleResult) map[string]any {
	result := map[string]any{"ok": true, "ip": lifecycle.IP}
	if lifecycle.AlreadyRunning {
		result["alreadyRunning"] = true
	}
	for key, value := range map[string]string{
		"resumedCaptureToken": lifecycle.ResumedCaptureToken,
		"resumedGeneration":   lifecycle.ResumedGeneration,
		"resumedFrom":         lifecycle.ResumedFrom,
	} {
		if value != "" {
			result[key] = value
		}
	}
	// What the start restored: a disk_only start answered running with every
	// guest process gone, and nothing told the caller (start_restore.go).
	if lifecycle.Restore != "" {
		result["restore"] = lifecycle.Restore
		result["ramRestored"] = lifecycle.Restore != startRestoreDiskOnly
	}
	return result
}

// warmChunksPayload is the sandbox.warm_chunks payload: the refs of a
// published stop generation a peer should materialize ahead of a /resume.
type warmChunksPayload struct {
	SandboxID   string `json:"sandboxId"`
	SnapVersion int64  `json:"snapVersion"`
	Refs        struct {
		RootfsManifestKey string `json:"rootfsManifestKey,omitempty"`
		RootfsSizeBytes   int64  `json:"rootfsSizeBytes,omitempty"`
		MemManifestKey    string `json:"memManifestKey,omitempty"`
		MemSizeBytes      int64  `json:"memSizeBytes,omitempty"`
		SidecarS3Key      string `json:"sidecarS3Key,omitempty"`
		SidecarSizeBytes  int64  `json:"sidecarSizeBytes,omitempty"`
		S3Bucket          string `json:"s3Bucket,omitempty"`
		DescriptorKey     string `json:"descriptorKey,omitempty"`
		DescriptorETag    string `json:"descriptorETag,omitempty"`
		Generation        string `json:"generation,omitempty"`
		// The stop epoch the generation was published under. Carried into the
		// replica's incarnation marker, so a later /resume with the same token
		// recognizes the replica instead of materializing it again. An older
		// control plane omits it; generation equality alone then matches.
		CaptureToken string `json:"captureToken,omitempty"`
	} `json:"refs"`
}

// parseWarmChunksPayload ignores decode errors on purpose, as the handler
// always has: a malformed payload yields empty refs and fails as such.
func parseWarmChunksPayload(raw json.RawMessage) warmChunksPayload {
	var p warmChunksPayload
	_ = json.Unmarshal(raw, &p)
	return p
}

func (p warmChunksPayload) snapRefs() SnapRefs {
	return SnapRefs{
		RootfsManifestKey: p.Refs.RootfsManifestKey,
		RootfsSizeBytes:   p.Refs.RootfsSizeBytes,
		MemManifestKey:    p.Refs.MemManifestKey,
		MemSizeBytes:      p.Refs.MemSizeBytes,
		SidecarS3Key:      p.Refs.SidecarS3Key,
		SidecarSizeBytes:  p.Refs.SidecarSizeBytes,
		S3Bucket:          p.Refs.S3Bucket,
		DescriptorKey:     p.Refs.DescriptorKey,
		DescriptorETag:    p.Refs.DescriptorETag,
		Generation:        p.Refs.Generation,
		CaptureToken:      p.Refs.CaptureToken,
	}
}

// prepareJailForCopy readies a stopped sandbox's jail for sandbox.archive or
// sandbox.transfer. The caller holds the snapshot lifecycle lock.
//
//  1. An interrupted stop snapshot publication is converged
//     (recoverSnapshotRestoreTransaction): rolled back, finished, or
//     quarantined. Its only remaining error, a running sandbox, fails the
//     command as before.
//  2. Restore candidates (.stop-snap-restore-*) are removed: with no journal
//     left none of them can ever be published. A standalone fetch or warm
//     replica materializes its candidate WITHOUT the lifecycle lock, so while
//     another command is in flight on the sandbox nothing is removed; those
//     candidates are returned instead, for the caller to leave out of the copy.
//     A candidate that unexpectedly holds an old generation backup is
//     quarantined, never deleted (removeOrphanRestoreCandidate).
//  3. Quarantine directories (.stop-snap-broken-*) are left alone and ride
//     along with the copy. One can hold the only copy of the guest's newest
//     disk, and both callers lose the source: archive removes the jail once
//     the tarball is in object storage, and a migration's delete_dir removes
//     the source jail after a transfer. Nothing on the receiving side reads
//     them (resume only looks at rootfs.ext4 and stop-snap/ at the jail root),
//     so shipping them costs bytes, not correctness.
func prepareJailForCopy(sandboxID, jailDir string) (excludes []string, err error) {
	if _, statErr := os.Lstat(jailDir); os.IsNotExist(statErr) {
		return nil, nil
	}
	// Volume block nodes and the volume helper socket are this host's view of
	// devices the volume daemon serves; volume data travels through its own
	// commits, never with the jail.
	var volExcludes []string
	for _, name := range []string{"vol", filepath.Base(volHelperSocket(sandboxID))} {
		if _, statErr := os.Lstat(filepath.Join(jailDir, name)); statErr == nil {
			volExcludes = append(volExcludes, name)
		}
	}
	excludes, err = prepareJailForCopyRestore(sandboxID, jailDir)
	return append(volExcludes, excludes...), err
}

func prepareJailForCopyRestore(sandboxID, jailDir string) (excludes []string, err error) {
	if err := recoverSnapshotRestoreTransaction(sandboxID, jailDir); err != nil {
		return nil, fmt.Errorf("recover interrupted stop snapshot restore: %w", err)
	}
	leftovers := listSnapshotRestoreLeftovers(jailDir)
	if len(leftovers.candidates) == 0 {
		return nil, nil
	}
	journalPresent := false
	if _, statErr := os.Lstat(snapshotRestoreJournalPath(jailDir)); !os.IsNotExist(statErr) {
		journalPresent = true
	}
	busy := sandboxBusyElsewhere(sandboxID)
	removed := 0
	for _, candidate := range leftovers.candidates {
		if !busy && !journalPresent {
			if rmErr := removeOrphanRestoreCandidate(jailDir, candidate); rmErr == nil {
				removed++
				continue
			} else {
				log.Printf("[host-agent] sandbox %s: restore candidate %s not removed before copy: %v", sandboxID, filepath.Base(candidate), rmErr)
			}
		}
		excludes = append(excludes, filepath.Base(candidate))
	}
	if removed > 0 {
		log.Printf("[host-agent] sandbox %s: removed %d orphaned restore candidate(s) before copying the jail", sandboxID, removed)
	}
	return excludes, nil
}

// archiveTarArgs are the arguments to `nice` for the archive tarball. nice +
// idle-ionice + bounded zstd threads so archiving a stopped box cannot
// CPU-starve serving VMs on the host. Excludes are jail-root entry names,
// matched anchored and literally so an entry of the same name nested inside a
// quarantine directory is still archived.
func archiveTarArgs(archPath, vmsRoot, sandboxID string, excludes []string) []string {
	args := []string{"-n", "19", "ionice", "-c", "3", "tar", "-I", "zstd -T2", "-cf", archPath}
	if len(excludes) > 0 {
		args = append(args, "--anchored", "--no-wildcards")
		for _, name := range excludes {
			args = append(args, "--exclude="+sandboxID+"/"+name)
		}
	}
	return append(args, "-C", vmsRoot, sandboxID)
}

// restoreTarArgs are the arguments to `nice` for EXTRACTING a restore/unarchive
// tarball. The I/O priority MUST follow the caller, not the tar invocation,
// because the two cases are opposites:
//
//   - background=false — the USER-FACING restores: sandbox.unarchive's tarball
//     fallback and sandbox.restore_from_backup. A human is blocked on this
//     extract; their box does not come back until the multi-GB rootfs is on
//     disk. It runs at near-full speed.
//   - background=true — a genuinely background extract nobody is waiting on
//     (none exists today; the branch is here so a future background caller
//     inherits the throttle by asking for it, not by accident). It keeps the
//     idle-ionice discipline so it yields the disk entirely to co-resident
//     guest boots — the inverse/mirror of archiveTarArgs.
//
// Why the split exists (2026-10-14 slow-load incident): the 2026-10-13 idle-I/O
// change made BOTH callers UNCONDITIONALLY `nice -n 19 ionice -c 3` (idle class)
// with a 2-thread decompress — the compress-side discipline archiveTarArgs uses
// so a STOPPED box's archive cannot starve serving VMs. But restore is the
// opposite case: a user is waiting. The idle I/O class only gets disk time when
// nothing in the best-effort class wants it, so a single co-resident guest
// cold-boot's virtio-blk read stream starves the extract outright — a multi-GB
// rootfs that extracts in ~10s at best-effort took ~100s under idle ionice. That
// was a dominant tail on archived-session loads and on new sessions landing on a
// host currently receiving a box.
//
// Foreground path is the middle ground the incident called for — fast for the
// waiting user, still fair to co-resident boots, NOT a return to the pre-incident
// "stomp everything" extract:
//   - ionice -c 2 -n 4: best-effort class at NORMAL priority, not idle (-c 3).
//     The extract shares disk fairly with a co-resident boot (also best-effort
//     -n 4) instead of being starved by it, and does NOT preempt it either.
//     Pinning this explicitly decouples the I/O priority from the CPU nice below
//     (without it, nice +10 would derive a near-idle best-effort I/O priority of
//     6 and quietly re-throttle the user).
//   - zstd -T0: uncap the decompress to all cores instead of -T2.
//   - nice -n 10: a light CPU nice, not the -n 19 floor — under CPU contention
//     the extract yields to guest vCPU threads (nice 0), but it is nowhere near
//     the old throttle, and nice has zero effect when the host is not contended.
func restoreTarArgs(tarPath, destDir string, background bool) []string {
	if background {
		// Idle throttle — mirror of archiveTarArgs. ONLY for an extract nobody is
		// waiting on: idle I/O class yields the disk entirely to co-resident boots,
		// -T2 caps decompress CPU the same way the compress side is capped.
		return []string{"-n", "19", "ionice", "-c", "3", "tar", "-I", "zstd -T2", "-xf", tarPath, "-C", destDir}
	}
	// User-facing: best-effort (not idle) I/O at normal priority + all-core
	// decompress + only a light nice. Fast for the waiting user, fair to boots.
	return []string{"-n", "10", "ionice", "-c", "2", "-n", "4", "tar", "-I", "zstd -T0", "-xf", tarPath, "-C", destDir}
}

// transferRsyncArgs are the rsync arguments for a cross-host transfer of the
// bare jail directory (no trailing slash: rsync recreates vms/<id>/ remotely).
// Exclude patterns are anchored at the transfer root, so they only match
// jail-root entries.
func transferRsyncArgs(src, dst, sandboxID string, excludes []string) []string {
	args := []string{"-a", "-e", "ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes"}
	for _, name := range excludes {
		args = append(args, "--exclude=/"+sandboxID+"/"+name)
	}
	return append(args, src, dst)
}
