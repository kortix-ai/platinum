package main

// Node share (docs/internal/volume-node-share-plan.md, P1d): sandboxes on
// this host mount a volume's node replica (vold/replica.go, mounted by this
// host's kernel under volReplicaMntRoot) over nodefs instead of a block
// device of their own. Nothing is added to the VM: the guest's invm-agent
// dials vsock CID 2 port 18050, which Cloud Hypervisor forwards to this
// sandbox's unix socket <jail>/vsock.sock_18050, and relays its FUSE mount
// over that stream to one process-wide nodefs.Hub. The listener a
// connection arrives on is the guest's identity: the Hub's authorizer gives
// that sandbox exactly its own attachments (id, replica root, subdir,
// read-only), never another's.
//
// What this host serves is the share registry: every node attachment of
// every sandbox here, written to <dataRoot>/vol-shares.json on each change
// so an agent restart serves (and remounts) them again. The control plane
// is the authority: a boot's volMounts replace a sandbox's set, and
// volume.share.attach / volume.share.detach change one attachment.
//
//	volume.share.attach {sandboxId, attachmentId, replicaId, volumeId,
//	                     mountPath, subPath, readOnly} -> {attachmentId}
//	volume.share.detach {sandboxId, attachmentId, mountPath, convert?} -> {}
//	guest vol_share_mount   {attachment_id, mount_path, read_only}
//	guest vol_share_unmount {attachment_id, mount_path}

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volSharePort is the guest's vsock port for node shares (the relay's
// dial); CH forwards it to <jail>/vsock.sock_18050.
const volSharePort = 18050

// volShareAtt is one node attachment of a sandbox on this host.
type volShareAtt struct {
	AttachmentID string `json:"attachmentId"`
	ReplicaID    string `json:"replicaId"`
	VolumeID     string `json:"volumeId"`
	MountPath    string `json:"mountPath"`
	SubPath      string `json:"subPath,omitempty"`
	ReadOnly     bool   `json:"readOnly,omitempty"`
}

func (a volShareAtt) valid() error {
	switch {
	case validateIdentifier("attachment_id", a.AttachmentID) != nil, a.ReplicaID == "", a.VolumeID == "":
		return errors.New("attachmentId, replicaId and volumeId are required")
	case strings.ContainsAny(a.VolumeID, "/\\\x00") || a.VolumeID == "." || a.VolumeID == "..":
		return errors.New("bad volumeId")
	case !volGuestDataMount(a.MountPath):
		return fmt.Errorf("mountPath %q is not a data mount path", a.MountPath)
	}
	return nil
}

var (
	volSharesMu sync.Mutex
	// volShares: sandbox id -> attachment id -> attachment.
	volShares = map[string]map[string]volShareAtt{}
	// volShareListeners: sandbox id -> its nodefs listener.
	volShareListeners = map[string]*volShareListener{}

	volShareHubOnce sync.Once
	// volShareHubV is set once by volShareHub; read without the Once by the
	// paths that only act on a hub that already exists.
	volShareHubV atomic.Pointer[nodefs.Hub]
)

type volShareListener struct {
	ln   net.Listener
	path string
}

func volShareStatePath() string { return filepath.Join(dataRoot, "vol-shares.json") }

func volShareSocket(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), fmt.Sprintf("vsock.sock_%d", volSharePort))
}

// volShareRoot is the host directory an attachment's replica is mounted at.
func volShareRoot(volumeID string) string { return filepath.Join(volReplicaMntRoot(), volumeID, "mnt") }

// volShareHub is the one Hub every sandbox's share connections are served by.
func volShareHub() *nodefs.Hub {
	volShareHubOnce.Do(func() {
		volShareHubV.Store(nodefs.NewHub(nodefs.Config{Authorize: volShareAuthorize}))
	})
	return volShareHubV.Load()
}

// volShareAuthorize answers for the peer label of a listener: the sandbox's
// socket path. A label that is not one of this host's share sockets gets
// nothing.
func volShareAuthorize(peer string) ([]nodefs.Attachment, error) {
	sandboxID := filepath.Base(filepath.Dir(peer))
	if sandboxID == "" || volShareSocket(sandboxID) != peer {
		return nil, nil
	}
	var out []nodefs.Attachment
	for _, a := range volSharesOf(sandboxID) {
		out = append(out, nodefs.Attachment{ID: a.AttachmentID, Options: nodefs.Options{
			Root: volShareRoot(a.VolumeID), Subdir: a.SubPath, ReadOnly: a.ReadOnly}})
	}
	return out, nil
}

// volSharesOf is a sandbox's attachments, by mount path.
func volSharesOf(sandboxID string) []volShareAtt {
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	out := make([]volShareAtt, 0, len(volShares[sandboxID]))
	for _, a := range volShares[sandboxID] {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].MountPath < out[j].MountPath })
	return out
}

func volShareSaveLocked() {
	b, err := json.Marshal(volShares)
	if err != nil {
		return
	}
	if err := writeFileAtomic(volShareStatePath(), b, 0o600); err != nil {
		log.Printf("[host-agent] node shares: save %s: %v", volShareStatePath(), err)
	}
}

// volShareLoad reads the registry an earlier agent wrote.
func volShareLoad() {
	b, err := os.ReadFile(volShareStatePath())
	if err != nil {
		return
	}
	var m map[string]map[string]volShareAtt
	if err := json.Unmarshal(b, &m); err != nil {
		log.Printf("[host-agent] node shares: %s: %v", volShareStatePath(), err)
		return
	}
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	for sid, atts := range m {
		if validateIdentifier("sandbox_id", sid) != nil {
			continue
		}
		for id, a := range atts {
			if a.valid() != nil || id != a.AttachmentID {
				delete(atts, id)
			}
		}
		if len(atts) > 0 {
			volShares[sid] = atts
		}
	}
}

func volShareRegister(sandboxID string, a volShareAtt) {
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	if volShares[sandboxID] == nil {
		volShares[sandboxID] = map[string]volShareAtt{}
	}
	volShares[sandboxID][a.AttachmentID] = a
	volShareSaveLocked()
}

func volShareDeregister(sandboxID, attachmentID string) {
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	if atts := volShares[sandboxID]; atts != nil {
		delete(atts, attachmentID)
		if len(atts) == 0 {
			delete(volShares, sandboxID)
		}
	}
	volShareSaveLocked()
}

// volShareSet replaces a sandbox's attachments with a boot's.
func volShareSet(sandboxID string, atts []volShareAtt) {
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	if len(atts) == 0 {
		if _, had := volShares[sandboxID]; !had {
			return
		}
		delete(volShares, sandboxID)
	} else {
		m := make(map[string]volShareAtt, len(atts))
		for _, a := range atts {
			m[a.AttachmentID] = a
		}
		volShares[sandboxID] = m
	}
	volShareSaveLocked()
}

// volParseShares picks a boot's node attachments out of its volMounts
// (entries with share "node"; volParseMounts leaves them out).
func volParseShares(raw json.RawMessage) []volShareAtt {
	var entries []json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &entries) != nil {
		return nil
	}
	var out []volShareAtt
	for _, e := range entries {
		var s struct {
			Share string `json:"share"`
			volShareAtt
		}
		if json.Unmarshal(e, &s) != nil || s.Share != "node" {
			continue
		}
		if err := s.volShareAtt.valid(); err != nil {
			log.Printf("[host-agent] volMounts: node attachment %q: %v", s.AttachmentID, err)
			continue
		}
		out = append(out, s.volShareAtt)
	}
	return out
}

// isVolShareEntry is a volMounts entry that is a node attachment.
func isVolShareEntry(e json.RawMessage) bool {
	var s struct {
		Share string `json:"share"`
	}
	return json.Unmarshal(e, &s) == nil && s.Share == "node"
}

// volShareFromBoot takes a boot op's node attachments as the sandbox's set.
// An absent volMounts (no mounts at all) is an empty set.
func volShareFromBoot(sandboxID string, raw json.RawMessage) {
	if validateIdentifier("sandbox_id", sandboxID) != nil {
		return
	}
	volShareSet(sandboxID, volParseShares(raw))
}

// volShareEnsureListener starts the sandbox's share socket if it has an
// attachment and the socket is not there (the jail can be recreated under it).
func volShareEnsureListener(sandboxID string) {
	if len(volSharesOf(sandboxID)) == 0 {
		return
	}
	path := volShareSocket(sandboxID)
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	if l := volShareListeners[sandboxID]; l != nil {
		if _, err := os.Stat(path); err == nil {
			return
		}
		l.ln.Close()
		delete(volShareListeners, sandboxID)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		log.Printf("[host-agent] %s: node share socket dir: %v", sandboxID, err)
		return
	}
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		log.Printf("[host-agent] %s: node share socket: %v", sandboxID, err)
		return
	}
	// CH connects as root; nothing else on the host needs it.
	_ = os.Chmod(path, 0o600)
	volShareListeners[sandboxID] = &volShareListener{ln: ln, path: path}
	go func() {
		defer guard("volShare")
		if err := volShareHub().Serve(ln, path); err != nil && !errors.Is(err, net.ErrClosed) {
			log.Printf("[host-agent] %s: node share socket: %v", sandboxID, err)
		}
	}()
}

// volShareStopListener closes the sandbox's share socket (its VM is down).
// Sessions stay: a memory resume on this host resumes them.
func volShareStopListener(sandboxID string) {
	volSharesMu.Lock()
	l := volShareListeners[sandboxID]
	delete(volShareListeners, sandboxID)
	volSharesMu.Unlock()
	if l != nil {
		l.ln.Close()
		_ = os.Remove(l.path)
	}
}

// volShareSessionWait bounds how long a close waits for sessions to stop.
const volShareSessionWait = 5 * time.Second

// volShareColdBoot: a new VM for the sandbox, which no session can resume.
func volShareColdBoot(sandboxID string) {
	if volShareHubV.Load() != nil {
		volShareHub().ClosePeer(volShareSocket(sandboxID), volShareSessionWait)
	}
	volShareEnsureListener(sandboxID)
}

// volShareDropSandbox: the sandbox is gone. Its sessions end and its
// attachments leave the registry.
func volShareDropSandbox(sandboxID string) {
	volShareStopListener(sandboxID)
	if volShareHubV.Load() != nil {
		volShareHub().ClosePeer(volShareSocket(sandboxID), volShareSessionWait)
	}
	volShareSet(sandboxID, nil)
}

// Seams for tests: the guest verb and the wait for the replica's host mount.
var (
	volShareGuestFn = func(ctx context.Context, sandboxID string, r volGuestReq, timeout time.Duration) (volGuestResp, error) {
		return volGuestCall(ctx, sandboxID, r, timeout)
	}
	volShareReplicaReadyFn = volShareReplicaReady
)

// volShareReplicaReady waits until the replica is mounted on this host
// (volume.replica.open may run after the attach that needs it).
func volShareReplicaReady(ctx context.Context, replicaID string) error {
	c := volClient()
	if c == nil {
		return errVolUnavailable
	}
	delay := 100 * time.Millisecond
	for {
		rs, err := c.Replicas(ctx)
		if err == nil {
			for _, r := range rs {
				if r.ReplicaID == replicaID && r.Mounted {
					return nil
				}
			}
		}
		select {
		case <-ctx.Done():
			return &vold.CodedError{Code: "replica_not_open", Msg: fmt.Sprintf("the node replica %s is not mounted on this host", replicaID), Retryable: true}
		case <-time.After(delay):
		}
		if delay *= 2; delay > time.Second {
			delay = time.Second
		}
	}
}

// volShareReplicaWait bounds the wait for a replica's host mount.
var volShareReplicaWait = 90 * time.Second

// volShareGuestMount mounts one attachment in the guest (idempotent there).
func volShareGuestMount(ctx context.Context, sandboxID string, a volShareAtt) error {
	rctx, cancel := context.WithTimeout(ctx, volShareReplicaWait)
	err := volShareReplicaReadyFn(rctx, a.ReplicaID)
	cancel()
	if err != nil {
		return err
	}
	volShareEnsureListener(sandboxID)
	r, err := volShareGuestFn(ctx, sandboxID, volGuestReq{Op: "vol_share_mount", AttachmentID: a.AttachmentID, MountPath: a.MountPath, ReadOnly: a.ReadOnly}, 30*time.Second)
	if err != nil {
		return err
	}
	if !r.OK {
		if ce := volMountPathErr(r); ce != nil {
			return ce
		}
		return volGuestErr("vol_share_mount", r)
	}
	return nil
}

// volShareMountAll mounts every attachment of the sandbox in the guest (a
// boot, a resume, an agent restart), one error per attachment.
func volShareMountAll(ctx context.Context, sandboxID string) (atts []volShareAtt, errs []error) {
	atts = volSharesOf(sandboxID)
	errs = make([]error, len(atts))
	for i, a := range atts {
		errs[i] = volShareGuestMount(ctx, sandboxID, a)
		if errs[i] != nil {
			log.Printf("[host-agent] %s: node share %s at %s: %v", sandboxID, a.AttachmentID, a.MountPath, errs[i])
		}
	}
	return atts, errs
}

// volShareRemounts counts the background remounts in flight, so a test can
// wait for them before it swaps the hooks they call.
var volShareRemounts sync.WaitGroup

// volShareBackground runs a remount in the background, counted in volShareRemounts.
func volShareBackground(f func()) {
	volShareRemounts.Add(1)
	go func() {
		defer volShareRemounts.Done()
		f()
	}()
}

// volShareRemountSettle is how long a remount waits first: a relay that is
// redialing (its backoff tops out at 500 ms) either resumes its session or
// is refused and aborts in that time. Asked earlier, the guest would find it
// still alive, keep it, and be left with an aborted mount once it is refused.
var volShareRemountSettle = 3 * time.Second

// volShareRemountAndReport re-issues every attachment's guest mount after a
// memory resume or an agent restart (a relay that outlived its window, or
// whose session this agent no longer has, aborted its mount) and reports
// each one mounted.
func volShareRemountAndReport(sandboxID string) {
	volShareRemountAfter(sandboxID, volShareRemountSettle)
}

// volShareMovedRemounts is when a moved image's shares are mounted again
// after its restore. Its relay is refused at its first redial, which comes
// within a few hundred ms of the restore, so the first try usually replaces
// it; the later ones catch a relay still redialing at the earlier one (the
// guest keeps a live relay, and would be left with an aborted mount).
var volShareMovedRemounts = []time.Duration{250 * time.Millisecond, 750 * time.Millisecond, 2 * time.Second}

// volShareRemountMoved re-issues every guest mount of a sandbox whose image's
// shares moved here, at volShareMovedRemounts. Each call is idempotent: a
// relay still serving is kept.
func volShareRemountMoved(sandboxID string) {
	for _, d := range volShareMovedRemounts {
		volShareRemountAfter(sandboxID, d)
	}
}

func volShareRemountAfter(sandboxID string, settle time.Duration) {
	time.Sleep(settle)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	atts, errs := volShareMountAll(ctx, sandboxID)
	for i, a := range atts {
		if errs[i] == nil {
			volReport(sandboxID, a.AttachmentID, vold.MountReport{State: "mounted"})
		}
	}
}

func volCmdShareAttach(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID string `json:"sandboxId"`
		volShareAtt
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil || p.volShareAtt.valid() != nil {
		return nil, fmt.Errorf("volume.share.attach: invalid payload")
	}
	volShareRegister(p.SandboxID, p.volShareAtt)
	if err := volShareGuestMount(ctx, p.SandboxID, p.volShareAtt); err != nil {
		// Nothing reads as attached: the control plane ends the row.
		volShareDeregister(p.SandboxID, p.AttachmentID)
		if volShareHubV.Load() != nil {
			volShareHub().CloseAttachment(volShareSocket(p.SandboxID), p.AttachmentID, volShareSessionWait)
		}
		return nil, err
	}
	return map[string]any{"attachmentId": p.AttachmentID}, nil
}

func volCmdShareDetach(ctx context.Context, payload json.RawMessage) (any, error) {
	var p struct {
		SandboxID    string `json:"sandboxId"`
		AttachmentID string `json:"attachmentId"`
		MountPath    string `json:"mountPath"`
	}
	if err := json.Unmarshal(payload, &p); err != nil || validateIdentifier("sandbox_id", p.SandboxID) != nil || p.AttachmentID == "" {
		return nil, fmt.Errorf("volume.share.detach: invalid payload")
	}
	// The registry's path, else the control plane's (a registry that lost
	// the entry must still take the share out of the guest).
	mountPath := p.MountPath
	for _, a := range volSharesOf(p.SandboxID) {
		if a.AttachmentID == p.AttachmentID {
			mountPath = a.MountPath
		}
	}
	vmsMu.Lock()
	_, running := vms[p.SandboxID]
	vmsMu.Unlock()
	if running && volGuestDataMount(mountPath) {
		r, err := volShareGuestFn(ctx, p.SandboxID, volGuestReq{Op: "vol_share_unmount", AttachmentID: p.AttachmentID, MountPath: mountPath}, 30*time.Second)
		if err != nil {
			return nil, err
		}
		if !r.OK {
			return nil, volGuestErr("vol_share_unmount", r)
		}
	}
	volShareDeregister(p.SandboxID, p.AttachmentID)
	if volShareHubV.Load() != nil {
		volShareHub().CloseAttachment(volShareSocket(p.SandboxID), p.AttachmentID, volShareSessionWait)
	}
	if len(volSharesOf(p.SandboxID)) == 0 {
		volShareStopListener(p.SandboxID)
	}
	return map[string]any{}, nil
}

// volShareReleaseRoot ends every session still served from a replica's
// mount before the replica closes: the control plane closes a replica only
// once none of its attachments is live, and a dormant session would keep
// the file system busy for a day.
func volShareReleaseRoot(volumeID string) {
	if volShareHubV.Load() != nil && volumeID != "" {
		volShareHub().CloseRoot(volShareRoot(volumeID), volShareSessionWait)
	}
}

// ── memory images ─────────────────────────────────────────────────────────

const volShareSnapFile = "vol-shares.json"

// volShareSnapshot records, next to a memory image, the attachments its
// guest has mounted.
func volShareSnapshot(sandboxID, snapDir string) {
	atts := volSharesOf(sandboxID)
	path := filepath.Join(snapDir, volShareSnapFile)
	if len(atts) == 0 {
		_ = os.Remove(path)
		return
	}
	b, _ := json.Marshal(atts)
	if err := writeFileAtomic(path, b, 0o600); err != nil {
		log.Printf("[host-agent] %s: node shares of the memory image: %v", sandboxID, err)
	}
}

// volShareDetachedFromImage names an attachment the memory image has
// mounted that this boot's set does not serve (detached, or drained to
// private): restored, the guest would keep a share mounted that nothing
// serves, at a path a private mount now needs. Such an image cold-boots. ""
// when every one is still served here.
//
// An attachment that moved to another replica of the same volume (a
// cross-host move, P7: the control plane rehomed it onto this host's
// replica) is still served: same volume, path, subdir and mode. Its relay's
// session stayed on the old host, so it is refused here and mounted again
// (volShareMovedInImage, volAfterRestore).
func volShareDetachedFromImage(sandboxID, snapDir string) string {
	img := volShareImage(snapDir)
	have := map[string]volShareAtt{}
	for _, a := range volSharesOf(sandboxID) {
		have[a.AttachmentID] = a
	}
	for _, a := range img {
		h, ok := have[a.AttachmentID]
		if !ok || !volShareSameServe(h, a) {
			return a.AttachmentID
		}
	}
	return ""
}

// volShareSameServe: the two serve the same files at the same path the same
// way, from any replica of the volume.
func volShareSameServe(a, b volShareAtt) bool {
	a.ReplicaID, b.ReplicaID = "", ""
	return a == b
}

// volShareImage is the attachments a memory image has mounted (nil when it
// has none, or the record is unreadable).
func volShareImage(snapDir string) []volShareAtt {
	b, err := os.ReadFile(filepath.Join(snapDir, volShareSnapFile))
	if err != nil {
		return nil
	}
	var img []volShareAtt
	if json.Unmarshal(b, &img) != nil {
		return nil
	}
	return img
}

// volShareMovedInImage: an attachment of the memory image is served here
// from another replica than the one it was mounted from. Its session is not
// in this hub, so the relay is refused as soon as it redials.
func volShareMovedInImage(sandboxID, snapDir string) bool {
	have := map[string]volShareAtt{}
	for _, a := range volSharesOf(sandboxID) {
		have[a.AttachmentID] = a
	}
	for _, a := range volShareImage(snapDir) {
		if h, ok := have[a.AttachmentID]; ok && h.ReplicaID != a.ReplicaID && volShareSameServe(h, a) {
			return true
		}
	}
	return false
}

// volShareStartup brings the shares of running VMs back after an agent
// restart: the registry, the sockets, and (off the startup path) each guest
// mount, since a relay whose session died with the old agent has aborted.
func volShareStartup() {
	volShareLoad()
	volSharesMu.Lock()
	ids := make([]string, 0, len(volShares))
	for sid := range volShares {
		ids = append(ids, sid)
	}
	volSharesMu.Unlock()
	for _, sid := range ids {
		vmsMu.Lock()
		_, running := vms[sid]
		vmsMu.Unlock()
		if !running {
			continue
		}
		volShareEnsureListener(sid)
		volShareBackground(func() { volShareRemountAndReport(sid) })
	}
}

// volShareInvalidate tells the guests served from a replica's root that the
// host changed these volume-relative paths there itself (a sync or a
// change-log apply into the replica, vol_replica_local.go). A no-op before
// any share was served.
func volShareInvalidate(root string, rels []string) {
	if h := volShareHubV.Load(); h != nil && len(rels) > 0 {
		h.Changed(root, rels)
	}
}
