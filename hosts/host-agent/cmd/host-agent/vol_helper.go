package main

import (
	"context"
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
	volGatewayInit()
	startVolSupervisor(ctx)
	if volClient() == nil {
		return
	}
	seen := map[string]bool{}
	var remount []vold.MountInfo
	chProcs, chOK := scanCHProcs()
	deadVMs := map[string]bool{}
	for _, m := range volAllMounts() {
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
				// not at the next sync, which may be long in coming.
				volGuestFS{sandboxID: m.SandboxID, root: m.MountPath}.dropStaged(ctx, m.MountID)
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
