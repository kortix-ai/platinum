package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// The in-guest `pt vol commit|pull|status` helper dials vsock CID 2 port
// 18049; CH forwards that to the host unix socket "<vsock socket>_18049". The
// connection's VM is the identity: only serials of that sandbox's mounts are
// accepted, at most 10 requests a second.

const volHelperPort = 18049

type volHelperReq struct {
	Op     string `json:"op"`
	Serial string `json:"serial"`
	// vol.wait: the commit to wait for, and for how long (ms, 0 = 30 s).
	// vol.commit, vol.pull: how long the request may run (ms, 0 = 5 min).
	Commit    string `json:"commit,omitempty"`
	TimeoutMs int64  `json:"timeout_ms,omitempty"`
}

type volHelperResp struct {
	OK           bool             `json:"ok"`
	CommitID     string           `json:"commit_id,omitempty"`
	Outcome      string           `json:"outcome,omitempty"`
	HeadCommitID string           `json:"head_commit_id,omitempty"`
	Overwritten  []vold.Overwrite `json:"overwritten,omitempty"`
	Skipped      []vold.Overwrite `json:"skipped,omitempty"`
	Error        string           `json:"error,omitempty"`
	Code         string           `json:"code,omitempty"`
	// Retryable: the failure may pass on a later try (the daemon was away).
	// Older guest helpers ignore it.
	Retryable bool `json:"retryable,omitempty"`
	// TimeoutMs on a commit or pull: the bound the request ran under.
	TimeoutMs    int64         `json:"timeout_ms,omitempty"`
	Holders      []vold.Holder `json:"holders,omitempty"`
	DirtyBytes   int64         `json:"dirty_bytes,omitempty"`
	LastCommitID string        `json:"last_commit_id,omitempty"`
}

type volHelperListener struct {
	ln     net.Listener
	path   string
	mu     sync.Mutex
	tokens float64
	last   time.Time
	// conns: connections open now (volHelperMaxConns).
	conns int
}

// The vol helper listens on a port every guest can open (vsock 18049), so
// what one connection may cost is the guest's to choose. A request is four
// short fields (volHelperReq), so a frame is bounded at 64 KiB, checked before
// anything is allocated; it used to be readJSON's 16 MiB, before the rate
// limit, on any number of connections: about 16 GiB of host memory per VM.
// Connections are capped too. The guest helper opens one per command, so a
// handful is normal; past volHelperMaxConns a connection is answered
// rate_limited (the guest retries), and past twice that it is closed unread.
const (
	volHelperMaxFrame = 64 << 10
	volHelperMaxConns = 32
)

// enter counts a new connection: 0 serve it, 1 answer it rate_limited, 2 drop it.
func (h *volHelperListener) enter() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.conns++
	switch {
	case h.conns <= volHelperMaxConns:
		return 0
	case h.conns <= 2*volHelperMaxConns:
		return 1
	}
	return 2
}

func (h *volHelperListener) leave() {
	h.mu.Lock()
	h.conns--
	h.mu.Unlock()
}

var (
	volHelpersMu sync.Mutex
	volHelpers   = map[string]*volHelperListener{}
)

func volHelperSocket(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), "vsock.sock_"+strconv.Itoa(volHelperPort))
}

// volEnsureHelperListener starts the sandbox's helper socket if it is not
// already listening. Called before boot or restore and at agent startup.
func volEnsureHelperListener(sandboxID string) {
	path := volHelperSocket(sandboxID)
	volHelpersMu.Lock()
	defer volHelpersMu.Unlock()
	if h := volHelpers[sandboxID]; h != nil {
		if _, err := os.Stat(path); err == nil {
			return
		}
		// The jail was recreated under the listener: bind again.
		h.ln.Close()
		delete(volHelpers, sandboxID)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		log.Printf("[host-agent] %s: helper socket dir: %v", sandboxID, err)
		return
	}
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		log.Printf("[host-agent] %s: helper socket: %v", sandboxID, err)
		return
	}
	// CH connects to this socket; nothing else on the host needs it. Under
	// PT_CH_UID that connector is the dedicated user, so hand it the socket: to
	// the running CH's own uid on a hotplug, the configured user before a launch.
	// Use openat2(RESOLVE_NO_SYMLINKS) + Fchmodat on the socket inode so a
	// compromised CH owning the jail dir cannot race-swap the socket for a symlink.
	_ = fchownChmodSocketInJail(filepath.Dir(path), filepath.Base(path), -1, 0o600)
	chownForRunningCH(jailAPISock(sandboxID), path)
	h := &volHelperListener{ln: ln, path: path, tokens: 10, last: time.Now()}
	volHelpers[sandboxID] = h
	go h.serve(sandboxID)
}

func volStopHelperListener(sandboxID string) {
	volHelpersMu.Lock()
	h := volHelpers[sandboxID]
	delete(volHelpers, sandboxID)
	volHelpersMu.Unlock()
	if h != nil {
		h.ln.Close()
		_ = os.Remove(h.path)
	}
}

// allow is a 10 requests/s token bucket per VM.
func (h *volHelperListener) allow() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	h.tokens += now.Sub(h.last).Seconds() * 10
	if h.tokens > 10 {
		h.tokens = 10
	}
	h.last = now
	if h.tokens < 1 {
		return false
	}
	h.tokens--
	return true
}

func (h *volHelperListener) serve(sandboxID string) {
	defer guard("volHelper")
	for {
		conn, err := h.ln.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			time.Sleep(100 * time.Millisecond)
			continue
		}
		go h.handle(sandboxID, conn)
	}
}

func (h *volHelperListener) handle(sandboxID string, conn net.Conn) {
	defer conn.Close()
	if uid := expectedCHUIDForJail(filepath.Dir(h.path)); uid >= 0 {
		if err := verifyUnixPeerUID(conn, uid); err != nil {
			log.Printf("[host-agent] %s: volHelper peer rejected: %v", sandboxID, err)
			return
		}
	}
	defer h.leave()
	switch h.enter() {
	case 1:
		var req volHelperReq
		if readJSONMax(conn, &req, 5*time.Second, volHelperMaxFrame) == nil {
			conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
			_ = writeJSON(conn, volHelperResp{Error: "too many connections", Code: "rate_limited"})
		}
		return
	case 2:
		return
	}
	for {
		var req volHelperReq
		if err := readJSONMax(conn, &req, 60*time.Second, volHelperMaxFrame); err != nil {
			return
		}
		var resp volHelperResp
		if !h.allow() {
			resp = volHelperResp{Error: "too many requests", Code: "rate_limited"}
		} else {
			resp = volHelperServe(sandboxID, req)
		}
		conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if err := writeJSON(conn, resp); err != nil {
			return
		}
	}
}

func volHelperErr(err error) volHelperResp {
	var ce *vold.CodedError
	if errors.As(err, &ce) {
		return volHelperResp{Error: ce.Msg, Code: ce.Code, Holders: ce.Holders}
	}
	return volHelperResp{Error: err.Error(), Code: "commit_failed"}
}

// A helper request runs under volHelperOpTimeout unless the guest asks for
// longer (timeout_ms on a commit or pull, up to volHelperOpMax): a commit of
// tens of GB can take longer than the default to land and merge. Within that,
// a request that finds the daemon away (a restart or a handoff) or a commit
// that loses its daemon under it is tried again for volHelperRetryWindow of
// waiting, so an older guest helper, which tries once, rides out a daemon
// restart too.
const (
	volHelperOpTimeout = 5 * time.Minute
	volHelperOpMax     = time.Hour
	// volHelperStatusWindow: a status is a quick look, so it waits only
	// briefly for a daemon that is away.
	volHelperStatusWindow = 10 * time.Second
)

var (
	volHelperRetryWindow = 2 * time.Minute
	volHelperBackoffMin  = 250 * time.Millisecond
	volHelperBackoffMax  = 5 * time.Second
)

func volHelperServe(sandboxID string, req volHelperReq) volHelperResp {
	ctx, cancel := context.WithTimeout(context.Background(), volHelperOpBound(req))
	defer cancel()
	resp := volHelperServeCtx(ctx, sandboxID, req)
	if req.Op == "vol.commit" || req.Op == "vol.pull" {
		// The bound applied, so a guest that asked for another one can
		// tell a host that ignores timeout_ms.
		resp.TimeoutMs = volHelperOpBound(req).Milliseconds()
	}
	return resp
}

// volHelperOpBound is how long req may run. A vol.wait's timeout_ms is its
// wait (volHelperWaitMax at most), not the request's.
func volHelperOpBound(req volHelperReq) time.Duration {
	if req.Op == "vol.wait" || req.TimeoutMs <= 0 {
		return volHelperOpTimeout
	}
	if d := time.Duration(req.TimeoutMs) * time.Millisecond; d < volHelperOpMax {
		return d
	}
	return volHelperOpMax
}

// volHelperWaitFor is how long a vol.wait waits for its commit.
func volHelperWaitFor(req volHelperReq) time.Duration {
	d := time.Duration(req.TimeoutMs) * time.Millisecond
	if d <= 0 {
		d = 30 * time.Second
	}
	return volShorter(d, volHelperWaitMax)
}

func volShorter(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}

// volHelperWindow is how long req waits out a daemon that is away: a wait
// no longer than its own timeout, a status briefly.
func volHelperWindow(req volHelperReq) time.Duration {
	switch req.Op {
	case "vol.wait":
		return volShorter(volHelperRetryWindow, volHelperWaitFor(req))
	case "vol.status":
		return volShorter(volHelperRetryWindow, volHelperStatusWindow)
	}
	return volHelperRetryWindow
}

// volHelperServeCtx answers req, trying again while the failure is one a
// later try can get past. The answer says whether its failure was such a one
// (retryable), for a guest helper or script that judges trying again itself.
func volHelperServeCtx(ctx context.Context, sandboxID string, req volHelperReq) volHelperResp {
	start, wait := time.Now(), volHelperWaitFor(req)
	window := volHelperWindow(req)
	backoff := volHelperBackoffMin
	// spent is the time the request has spent getting past failures: from
	// each failure to the next try at the operation, not that try's own run.
	// A commit that ran for minutes before the daemon died under it still
	// gets the whole window.
	var spent time.Duration
	var failedAt time.Time
	var last volHelperResp
	opFailed := false
	for {
		if req.Op == "vol.wait" {
			// The wait's timeout covers the time spent waiting for the
			// daemon too.
			left := wait - time.Since(start)
			req.TimeoutMs = left.Milliseconds()
			if req.TimeoutMs < 1 {
				req.TimeoutMs = 1
			}
		}
		tryStart := time.Now()
		resp, retry, ran := volHelperTry(ctx, sandboxID, req)
		if opFailed && resp.Code == "not_a_volume" {
			// The mount went away (its sandbox stopping) after a try at the
			// operation failed: that failure is the answer, and no later
			// try can get past it.
			last.Retryable = false
			return last
		}
		if !retry {
			return resp
		}
		resp.Retryable = true
		now := time.Now()
		if !failedAt.IsZero() {
			if ran {
				spent += tryStart.Sub(failedAt)
			} else {
				spent += now.Sub(failedAt)
			}
		}
		failedAt = now
		last, opFailed = resp, opFailed || ran
		if ctx.Err() != nil || spent+backoff > window {
			if req.Op == "vol.wait" && !ran && wait <= window {
				// The daemon was away for the whole wait: it ends as a
				// wait does, at its timeout.
				return volHelperResp{Error: "the volume daemon was unavailable until the timeout", Code: "wait_timeout"}
			}
			return resp
		}
		select {
		case <-ctx.Done():
			return last
		case <-time.After(backoff):
		}
		if backoff *= 2; backoff > volHelperBackoffMax {
			backoff = volHelperBackoffMax
		}
	}
}

// volHelperTry is one try at req. retry: the failure may pass on another
// try. ran: the operation itself was asked of the daemon.
func volHelperTry(ctx context.Context, sandboxID string, req volHelperReq) (resp volHelperResp, retry, ran bool) {
	ms, err := volSandboxMountsErr(sandboxID)
	if err != nil {
		// No daemon, or one that does not answer: it is restarting or
		// being handed over.
		return volHelperErr(errVolUnavailable), true, false
	}
	var mi *vold.MountInfo
	for _, m := range ms {
		if m.Device.Serial == req.Serial && req.Serial != "" {
			m := m
			mi = &m
			break
		}
	}
	if mi == nil {
		return volHelperResp{Error: "not a volume of this sandbox", Code: "not_a_volume"}, false, false
	}
	c := volClient()
	if c == nil {
		return volHelperErr(errVolUnavailable), true, false
	}
	switch req.Op {
	case "vol.wait":
		return volHelperWait(ctx, mi.MountID, req.Commit, time.Duration(req.TimeoutMs)*time.Millisecond), false, true
	case "vol.status":
		return volHelperResp{OK: true, DirtyBytes: mi.DirtyBytes, LastCommitID: mi.LastCommitID, HeadCommitID: mi.BaseRef.CommitID}, false, true
	case "vol.commit":
		if mi.ReadOnly {
			return volHelperErr(vold.ErrReadOnly), false, false
		}
		res, err := c.Commit(ctx, mi.MountID, mi.Generation, vold.CommitOpts{Reason: "helper", WaitMerge: true})
		if err != nil {
			return volHelperErr(err), volHelperRetryable(err), true
		}
		return volHelperResp{OK: true, CommitID: res.CommitID, Outcome: res.Outcome, HeadCommitID: res.HeadCommitID,
			Overwritten: res.Overwritten, Skipped: res.Skipped}, false, true
	case "vol.pull":
		// Not tried again once started: a pull unmounts and remounts the
		// guest's filesystem, and its failure is for the caller to judge.
		out, err := volPull(ctx, sandboxID, mi.MountID, nil)
		if err != nil {
			return volHelperErr(err), false, true
		}
		r := volHelperResp{OK: true}
		if cr, ok := out["commit"].(*vold.CommitResult); ok && cr != nil {
			r.CommitID, r.Outcome, r.Overwritten, r.Skipped = cr.CommitID, cr.Outcome, cr.Overwritten, cr.Skipped
		}
		if id, ok := out["mountedCommitId"].(string); ok {
			r.HeadCommitID = id
		}
		return r, false, true
	}
	return volHelperResp{Error: "unknown op " + req.Op, Code: "bad_request"}, false, false
}

// volHelperRetryable: a commit that failed this way may land on another try,
// because the daemon was away under it (it died, restarted, or was reopening
// the mount). A commit taken again holds every write the failed one would
// have, so trying again is safe. Any other failure, coded retryable or not
// (no object store, the guest would not freeze, a control plane error), is
// answered at once: the daemon already retries its own commits, and waiting
// here would only hold the guest up.
func volHelperRetryable(err error) bool {
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	var ce *vold.CodedError
	if errors.As(err, &ce) {
		return ce.Code == vold.ErrReopening.Code
	}
	// The mount was reopened under the request (a handoff on this host):
	// the next try finds its new generation, or finds it gone.
	if errors.Is(err, vold.ErrClosed) || errors.Is(err, vold.ErrNotFound) {
		return true
	}
	return volDaemonDiedUnder(err)
}

// volDaemonDiedUnder: the daemon died or restarted under the request (its
// connection was cut, or its socket was gone or not yet served).
func volDaemonDiedUnder(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) ||
		errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ENOENT)
}

// volGuestDataMount: a mount the guest's agent mounts at a path of its own
// (vol_mount), as opposed to the guest's root filesystem, which the guest
// boots from and never mounts again.
func volGuestDataMount(mountPath string) bool {
	return strings.HasPrefix(mountPath, "/") && strings.Trim(mountPath, "/") != ""
}

// volStartup runs before command polling: it brings up the daemon (which
// recovers every device) and the helper sockets of running VMs with mounts.
func volStartup(ctx context.Context) {
	volSeedKnownFromDisk()
	volGatewayInit()
	defer volShareStartup()
	startVolSupervisor(ctx)
	startSharedfsSupervisor(ctx)
	if volClient() == nil {
		if volDaemonRecovering.Load() {
			// The daemon is still waiting for a device to come back: its
			// mounts are reconciled once it is done (the supervisor installs
			// the client then). Command polling does not wait for that; only
			// the mounts on disk now are this reconcile's (a mount opened
			// since is a new VM's, in no need of it).
			onDisk := volMountIDsOnDisk()
			go func() {
				defer guard("volStartupReconcile")
				for start := time.Now(); volClient() == nil; {
					if time.Since(start) > volStartupReconcileMax {
						log.Printf("[host-agent] volumes: the daemon did not finish recovering in %s; mounts not reconciled", volStartupReconcileMax)
						return
					}
					select {
					case <-ctx.Done():
						return
					case <-time.After(time.Second):
					}
				}
				volReconcileStartup(onDisk)
			}()
		}
		return
	}
	volReconcileStartup(nil)
}

// volStartupReconcileMax bounds how long the startup reconcile waits for a
// recovering daemon to be adopted.
var volStartupReconcileMax = 15 * time.Minute

// volMountIDsOnDisk lists the mounts the daemon keeps on disk.
func volMountIDsOnDisk() map[string]bool {
	out := map[string]bool{}
	ents, _ := os.ReadDir(filepath.Join(volDataDir(), "mounts"))
	for _, e := range ents {
		out[e.Name()] = true
	}
	return out
}

// volReconcileStartup takes back the mounts a daemon serves after this agent
// (re)started: their VMs' helper sockets, the mounts of VMs that died while
// no agent ran, and guest remounts an interrupted pull left pending. With
// only set, it considers only those mounts.
func volReconcileStartup(only map[string]bool) {
	seen := map[string]bool{}
	var remount []vold.MountInfo
	chProcs, chOK := scanCHProcs()
	deadVMs := map[string]bool{}
	all := volAllMounts()
	if all != nil {
		// The change-log records of read-only views whose mounts ended
		// while no host agent ran (vol_logapply_view.go).
		volViewLogSweep(all)
	}
	for _, m := range all {
		if only != nil && !only[m.MountID] {
			continue
		}
		volNoteSandbox(m.SandboxID)
		if m.Closed {
			continue
		}
		vmsMu.Lock()
		_, running := vms[m.SandboxID]
		vmsMu.Unlock()
		if !running {
			// A mount whose VM died while the agent was down: nothing will
			// ever freeze it again, and its commits would fail on the
			// freeze for good. It is closed crash-consistently like the
			// mounts of a VM that dies under a running agent
			// (releaseDeadVM): its last writes land if it is still the
			// writer, and a root disk's are fenced if the sandbox has been
			// started elsewhere since.
			if chOK && !isPendingRecovery(m.SandboxID) && chProcs[filepath.Join(jailDirFor(m.SandboxID), "api.sock")] == 0 {
				deadVMs[m.SandboxID] = true
			}
			continue
		}
		remount = append(remount, m)
		if !seen[m.SandboxID] {
			seen[m.SandboxID] = true
			volEnsureHelperListener(m.SandboxID)
		}
	}
	for id := range deadVMs {
		log.Printf("[host-agent] %s: volumes of a VM that died while the agent was down: closing them crash-consistently", id)
		go volFinalCommitAndClose(id, false, false)
	}
	// A host agent that died inside a pull (between its guest unmount and
	// remount) left that guest without the volume, writing into an empty
	// directory while the mount read as mounted. vol_mount is a no-op where
	// the volume is mounted already.
	go func() {
		// First the copies a killed sync had not reported to vold: the
		// mount's next commit must not carry them as its own changes.
		if c := volClient(); c != nil {
			for _, m := range remount {
				if !m.ReadOnly {
					volLoadSyncState(m.MountID)
					ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
					volReadopt(ctx, c, m.MountID, m.Generation)
					cancel()
				}
			}
		}
		for _, m := range remount {
			if m.Device.Serial == "" || !volGuestDataMount(m.MountPath) {
				continue
			}
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
			if _, err := (volGuest{}).Mount(ctx, m.SandboxID, volGuestMountReq(m.MountPath, m.ReadOnly, m.View, m.Device)); err != nil {
				log.Printf("[host-agent] %s: volume %s after a restart: mount in the guest: %v", m.SandboxID, m.MountID, err)
			} else if !m.ReadOnly {
				// Temp files a sync the old process ran had staged: removed now,
				// not at the next sync, which may be long in coming. Under the
				// mount's gates, as a sync takes them: a sync that started since
				// has its own temp files on record, and they are not orphans.
				// Its own goroutine: a sync can hold them for minutes, and the
				// other mounts' remounts must not wait for that.
				go func() {
					defer volMountOpOnly(m.MountID)()
					defer volFileGate(m.MountID)()
					dctx, dcancel := context.WithTimeout(context.Background(), 20*time.Second)
					defer dcancel()
					volGuestFS{sandboxID: m.SandboxID, root: m.MountPath}.dropStaged(dctx, m.MountID)
				}()
			}
			cancel()
		}
		// What the old process's change-log runs owed these mounts died
		// with it (vol_logsettle.go).
		volLogSettleStartup(remount)
	}()
}

func volAllMounts() []vold.MountInfo {
	c := volClient()
	if c == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ms, err := c.Mounts(ctx, "")
	if err != nil {
		return nil
	}
	return ms
}

// volHelperWaitMax bounds one `pt-vol wait`.
const volHelperWaitMax = 4 * time.Minute

// volHelperWait answers once this mount shows a head that contains commit (a
// writer's publish, vol/handoff.ts on the CP), or the wait runs out
// (code wait_timeout). The CP holds each ask up to 30 s.
func volHelperWait(ctx context.Context, mountID, commit string, d time.Duration) volHelperResp {
	if commit == "" {
		return volHelperResp{Error: "a commit id is required", Code: "bad_request"}
	}
	if d <= 0 {
		d = 30 * time.Second
	}
	d = volShorter(d, volHelperWaitMax)
	end := time.Now().Add(d)
	for {
		left := time.Until(end)
		if left < 0 {
			left = 0
		}
		if left > 30*time.Second {
			left = 30 * time.Second
		}
		r, err := (volCP{}).WaitApplied(ctx, mountID, commit, left)
		if err != nil {
			var he *httpStatusError
			if errors.As(err, &he) && he.status < 500 {
				var body struct{ Error, Code string }
				if json.Unmarshal([]byte(he.body), &body) == nil && body.Code != "" {
					return volHelperResp{Error: body.Error, Code: body.Code}
				}
			}
			if time.Now().After(end) {
				return volHelperErr(err)
			}
			time.Sleep(time.Second)
			continue
		}
		if r.Applied {
			return volHelperResp{OK: true, CommitID: commit, HeadCommitID: r.MountedCommitID}
		}
		if !time.Now().Before(end) {
			return volHelperResp{Error: "the commit was not applied before the timeout", Code: "wait_timeout", HeadCommitID: r.MountedCommitID}
		}
	}
}
