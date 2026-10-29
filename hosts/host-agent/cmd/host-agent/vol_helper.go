package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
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
	Holders      []vold.Holder    `json:"holders,omitempty"`
	DirtyBytes   int64            `json:"dirty_bytes,omitempty"`
	LastCommitID string           `json:"last_commit_id,omitempty"`
}

type volHelperListener struct {
	ln     net.Listener
	path   string
	mu     sync.Mutex
	tokens float64
	last   time.Time
}

var (
	volHelpersMu sync.Mutex
	volHelpers   = map[string]*volHelperListener{}
)

func volHelperSocket(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), "vsock.sock_18049")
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
	// CH connects as root; nothing else on the host needs it.
	_ = os.Chmod(path, 0o600)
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
	for {
		var req volHelperReq
		if err := readJSON(conn, &req, 60*time.Second); err != nil {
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

func volHelperServe(sandboxID string, req volHelperReq) volHelperResp {
	c := volClient()
	if c == nil {
		return volHelperErr(errVolUnavailable)
	}
	var mi *vold.MountInfo
	for _, m := range volSandboxMounts(sandboxID) {
		if m.Device.Serial == req.Serial && req.Serial != "" {
			m := m
			mi = &m
			break
		}
	}
	if mi == nil {
		return volHelperResp{Error: "not a volume of this sandbox", Code: "not_a_volume"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	switch req.Op {
	case "vol.wait":
		return volHelperWait(ctx, mi.MountID, req.Commit, time.Duration(req.TimeoutMs)*time.Millisecond)
	case "vol.status":
		return volHelperResp{OK: true, DirtyBytes: mi.DirtyBytes, LastCommitID: mi.LastCommitID, HeadCommitID: mi.BaseRef.CommitID}
	case "vol.commit":
		if mi.ReadOnly {
			return volHelperErr(vold.ErrReadOnly)
		}
		res, err := c.Commit(ctx, mi.MountID, mi.Generation, vold.CommitOpts{Reason: "helper", WaitMerge: true})
		if err != nil {
			return volHelperErr(err)
		}
		return volHelperResp{OK: true, CommitID: res.CommitID, Outcome: res.Outcome, HeadCommitID: res.HeadCommitID,
			Overwritten: res.Overwritten, Skipped: res.Skipped}
	case "vol.pull":
		out, err := volPull(ctx, sandboxID, mi.MountID, nil)
		if err != nil {
			return volHelperErr(err)
		}
		r := volHelperResp{OK: true}
		if cr, ok := out["commit"].(*vold.CommitResult); ok && cr != nil {
			r.CommitID, r.Outcome, r.Overwritten, r.Skipped = cr.CommitID, cr.Outcome, cr.Overwritten, cr.Skipped
		}
		if id, ok := out["mountedCommitId"].(string); ok {
			r.HeadCommitID = id
		}
		return r
	}
	return volHelperResp{Error: "unknown op " + req.Op, Code: "bad_request"}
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
		if vold.IsReplicaOwner(m.SandboxID) {
			continue // a node replica: no VM, the daemon re-adopted it
		}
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
	if d > volHelperWaitMax {
		d = volHelperWaitMax
	}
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
