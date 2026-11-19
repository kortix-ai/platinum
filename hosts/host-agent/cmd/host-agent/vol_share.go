package main

// Node share (docs/internal/volume-node-share-plan.md, P1d): sandboxes on
// this host mount a volume's node replica (vold/replica.go, mounted by this
// host's kernel under volReplicaMntRoot) over nodefs instead of a block
// device of their own. Nothing is added to the VM: the guest's invm-agent
// dials vsock CID 2 port 18050, which Cloud Hypervisor forwards to this
// sandbox's unix socket <jail>/vsock.sock_18050, and relays its FUSE mount
// over that stream to the volume daemon's nodefs Hub (vold/shares.go). The
// listener a connection arrives on is the guest's identity: the daemon gives
// that socket exactly the grants this agent pushed for its sandbox (id,
// replica root, subdir, read-only), never another's.
//
// The hub, the sockets and the grants live in the daemon, which outlives
// this agent's restarts: a guest's relay, its session and a process writing
// through it never notice an agent restart. This agent drives them: it
// pushes a sandbox's grants whenever its attachments change (and every
// socket's to repair), asks a socket to listen or stop, and ends sessions.
// A daemon that starts afresh (a build handoff, a crash) is given all of it
// again (volShareResync), and the guests, whose sessions went with the old
// daemon, are remounted.
//
// A guest's identity is the socket it arrives on, which is its sandbox's
// jail path (volShareSocket): never a vsock CID, which a later VM can reuse.
// Each push carries the registry's place in this process's order
// (vold.ShareOrder), and the daemon never replaces a socket's grants with
// older ones, so a push that arrives late cannot give a detached sandbox its
// grant back.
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
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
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
	// Optional: a boot whose guest cannot mount it goes on without it
	// (vold.VolMount.Optional).
	Optional bool `json:"optional,omitempty"`
	// Kind: "" = served from the volume's node replica (vold); "sharedfs" =
	// a shared volume, served from this host's shared-volume client mount
	// (sharedfs.go), with no replica.
	Kind string `json:"kind,omitempty"`
}

func (a volShareAtt) valid() error {
	switch {
	case a.Kind != "" && a.Kind != sharedfsKind:
		return fmt.Errorf("unknown attachment kind %q", a.Kind)
	case validateIdentifier("attachment_id", a.AttachmentID) != nil, a.Kind != sharedfsKind && a.ReplicaID == "", a.VolumeID == "":
		return errors.New("attachmentId, replicaId (but for a sharedfs attachment) and volumeId are required")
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
	// volShareListening: the sandboxes whose share socket this agent asked
	// the daemon to serve (a daemon that starts afresh is asked again).
	volShareListening = map[string]bool{}

	// volShareSeq counts the registry's changes (under volSharesMu): a grant
	// push carries the seq of the registry it was read from, and the daemon
	// never replaces a socket's grants with older ones (vold.ShareOrder).
	volShareSeq uint64
	// volShareEpoch names this process's order: a daemon holding another's
	// takes no single socket's grants until it has a whole push of this one.
	volShareEpoch = func() string {
		b := make([]byte, 8)
		_, _ = rand.Read(b)
		return hex.EncodeToString(b)
	}()

	// volSharePushMu orders whole grant pushes.
	volSharePushMu sync.Mutex
	// volShareSyncMu guards volShareSynced and volShareWhole.
	volShareSyncMu sync.Mutex
	// volShareSynced is the daemon a whole push last reached: until another
	// one reaches the daemon in use, a sandbox's change pushes them all.
	// volShareWhole: that daemon takes only whole pushes (it predates
	// vold.Shares.SetPeerGrants).
	volShareSynced *vold.Client
	volShareWhole  bool
	// volShareLoaded: this process read the registry an earlier agent wrote.
	// Until then nothing is pushed: an empty registry would take away every
	// grant the daemon kept serving through the restart, and stop its sockets.
	volShareLoaded atomic.Bool
)

func volShareStatePath() string { return filepath.Join(dataRoot, "vol-shares.json") }

func volShareSocket(sandboxID string) string {
	return filepath.Join(jailDirFor(sandboxID), fmt.Sprintf("vsock.sock_%d", volSharePort))
}

// volShareRoot is the host directory an attachment's replica is mounted at.
func volShareRoot(volumeID string) string { return filepath.Join(volReplicaMntRoot(), volumeID, "mnt") }

// volShareAttRoot is the host directory an attachment is served from: its
// replica's mount, or a shared volume's client mount.
func volShareAttRoot(a volShareAtt) string {
	if a.Kind == sharedfsKind {
		return sharedfsRoot(a.VolumeID)
	}
	return volShareRoot(a.VolumeID)
}

// volShareGrants is what the daemon may serve, from the registry: each
// sandbox's socket gets exactly that sandbox's attachments.
func volShareGrants() map[string][]vold.ShareGrant {
	_, out := volShareGrantsAt()
	return out
}

// volShareGrantsAt is volShareGrants and the seq of the registry it read.
func volShareGrantsAt() (uint64, map[string][]vold.ShareGrant) {
	volSharesMu.Lock()
	defer volSharesMu.Unlock()
	out := make(map[string][]vold.ShareGrant, len(volShares))
	for sid := range volShares {
		out[volShareSocket(sid)] = volShareGrantsOfLocked(sid)
	}
	return volShareSeq, out
}

func volShareGrantsOfLocked(sandboxID string) []vold.ShareGrant {
	atts := volShares[sandboxID]
	gs := make([]vold.ShareGrant, 0, len(atts))
	for _, a := range atts {
		gs = append(gs, vold.ShareGrant{ID: a.AttachmentID, Root: volShareAttRoot(a), Subdir: a.SubPath, ReadOnly: a.ReadOnly})
	}
	sort.Slice(gs, func(i, j int) bool { return gs[i].ID < gs[j].ID })
	return gs
}

// volShareDaemonWait bounds one share call to the daemon.
const volShareDaemonWait = 10 * time.Second

// volSharePush sends the daemon every socket's grants: the repair (at
// startup, for a new daemon, after a failed push, and every minute from the
// supervisor). A guest's HELLO (a new mount or a resume) is checked against
// the grants, so an attachment is pushed before its guest mounts it and a
// detached one stops resuming once pushed.
func volSharePush(ctx context.Context) error {
	volSharePushMu.Lock()
	defer volSharePushMu.Unlock()
	c := volClient()
	if c == nil || !volShareLoaded.Load() {
		return errVolUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, volShareDaemonWait)
	defer cancel()
	seq, grants := volShareGrantsAt()
	err := c.ShareGrantsAt(ctx, vold.ShareOrder{Epoch: volShareEpoch, Seq: seq}, grants)
	volShareSyncMu.Lock()
	defer volShareSyncMu.Unlock()
	if volShareSynced != c {
		volShareWhole = false
	}
	if err == nil {
		volShareSynced = c
	} else {
		volShareSynced = nil
	}
	return err
}

// volSharePushSandbox sends the daemon the sandbox's grants alone, as the
// registry holds them now: the cost of an attach or a detach does not grow
// with the host's other attachments. Until a whole push reached this daemon
// (a new one, a failed push), or when the daemon predates the per-socket
// push, or when it holds no whole push of this process, it sends every
// socket's grants instead.
func volSharePushSandbox(ctx context.Context, sandboxID string) error {
	c := volClient()
	if c == nil || !volShareLoaded.Load() {
		return errVolUnavailable
	}
	volShareSyncMu.Lock()
	whole := volShareSynced != c || volShareWhole
	volShareSyncMu.Unlock()
	if whole {
		return volSharePush(ctx)
	}
	volSharesMu.Lock()
	o := vold.ShareOrder{Epoch: volShareEpoch, Seq: volShareSeq}
	gs := volShareGrantsOfLocked(sandboxID)
	volSharesMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, volShareDaemonWait)
	defer cancel()
	err := c.SharePeerGrants(ctx, o, volShareSocket(sandboxID), gs)
	var ce *vold.CodedError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, vold.ErrNotFound):
		volShareSyncMu.Lock()
		if volShareSynced == c {
			volShareWhole = true
		}
		volShareSyncMu.Unlock()
	case errors.As(err, &ce) && ce.Code == vold.ErrSharesOutOfOrder.Code:
	default:
		// It may or may not have landed: the next push is a whole one.
		volShareSyncMu.Lock()
		if volShareSynced == c {
			volShareSynced = nil
		}
		volShareSyncMu.Unlock()
		return err
	}
	return volSharePush(ctx)
}

// volSharePushNoted pushes every socket's grants, logging a failure.
func volSharePushNoted() {
	if err := volSharePush(context.Background()); err != nil && !errors.Is(err, errVolUnavailable) {
		log.Printf("[host-agent] node shares: push grants to the volume daemon: %v", err)
	}
}

// volSharePushSandboxNoted pushes after a change to the sandbox's
// attachments, logging a failure: the next push (every guest mount pushes
// first, and the supervisor every minute) carries it.
func volSharePushSandboxNoted(sandboxID string) {
	if err := volSharePushSandbox(context.Background(), sandboxID); err != nil && !errors.Is(err, errVolUnavailable) {
		log.Printf("[host-agent] %s: node shares: push grants to the volume daemon: %v", sandboxID, err)
	}
}

// volShareEnd ends sessions in the daemon (best effort: a daemon that is
// gone holds none).
func volShareEnd(req vold.ShareCloseReq) int {
	c := volClient()
	if c == nil {
		return 0
	}
	req.WaitMs = volShareSessionWait.Milliseconds()
	ctx, cancel := context.WithTimeout(context.Background(), volShareSessionWait+volShareDaemonWait)
	defer cancel()
	n, err := c.ShareClose(ctx, req)
	if err != nil {
		log.Printf("[host-agent] node shares: end sessions %+v: %v", req, err)
	}
	return n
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

var (
	// volShareSaveMu: one registry write at a time. volShareSaved is the seq
	// of the registry the file holds (under volShareSaveMu).
	volShareSaveMu sync.Mutex
	volShareSaved  uint64
)

// volShareSave writes the registry once it holds seq, unless a write that
// read it at seq or later already did: changes that wait here together
// share one write. It returns once the file holds the change, as before
// any push of it.
func volShareSave(seq uint64) {
	sharedfsKick() // a shared volume's client starts or stops with its attachments
	volShareSaveMu.Lock()
	defer volShareSaveMu.Unlock()
	if volShareSaved >= seq {
		return
	}
	// A copy, so the encoding holds no one else up.
	volSharesMu.Lock()
	at := volShareSeq
	snap := make(map[string]map[string]volShareAtt, len(volShares))
	for sid, atts := range volShares {
		m := make(map[string]volShareAtt, len(atts))
		for id, a := range atts {
			m[id] = a
		}
		snap[sid] = m
	}
	volSharesMu.Unlock()
	b, err := json.Marshal(snap)
	if err != nil {
		return
	}
	if err := writeFileAtomic(volShareStatePath(), b, 0o600); err != nil {
		log.Printf("[host-agent] node shares: save %s: %v", volShareStatePath(), err)
		return
	}
	volShareSaved = at
}

// volShareChangedLocked counts a change to the registry and returns its seq.
func volShareChangedLocked() uint64 {
	volShareSeq++
	return volShareSeq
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
	if volShares[sandboxID] == nil {
		volShares[sandboxID] = map[string]volShareAtt{}
	}
	volShares[sandboxID][a.AttachmentID] = a
	seq := volShareChangedLocked()
	volSharesMu.Unlock()
	volShareSave(seq)
	volSharePushSandboxNoted(sandboxID)
}

func volShareDeregister(sandboxID, attachmentID string) {
	volSharesMu.Lock()
	if atts := volShares[sandboxID]; atts != nil {
		delete(atts, attachmentID)
		if len(atts) == 0 {
			delete(volShares, sandboxID)
		}
	}
	seq := volShareChangedLocked()
	volSharesMu.Unlock()
	volShareSave(seq)
	volSharePushSandboxNoted(sandboxID)
}

// volShareSet replaces a sandbox's attachments with a boot's.
func volShareSet(sandboxID string, atts []volShareAtt) {
	volSharesMu.Lock()
	if len(atts) == 0 {
		if _, had := volShares[sandboxID]; !had {
			volSharesMu.Unlock()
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
	seq := volShareChangedLocked()
	volSharesMu.Unlock()
	volShareSave(seq)
	volSharePushSandboxNoted(sandboxID)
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

// volShareEnsureListener has the daemon serve the sandbox's share socket if
// the sandbox has an attachment: the grants first, then the socket, which the
// daemon keeps as it is when it already serves it (its connections are never
// touched) and serves anew when its file went (the jail can be recreated
// under it).
func volShareEnsureListener(sandboxID string) {
	if len(volSharesOf(sandboxID)) == 0 {
		return
	}
	volSharesMu.Lock()
	volShareListening[sandboxID] = true
	volSharesMu.Unlock()
	if err := volSharePushSandbox(context.Background(), sandboxID); err != nil {
		log.Printf("[host-agent] %s: node share grants: %v", sandboxID, err)
		return
	}
	c := volClient()
	if c == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), volShareDaemonWait)
	defer cancel()
	if err := c.ShareListen(ctx, volShareSocket(sandboxID)); err != nil {
		log.Printf("[host-agent] %s: node share socket: %v", sandboxID, err)
		return
	}
	// The vold daemon (root) binds this socket; CH (PT_CH_UID user) connects to
	// it, so hand it over. A boot-time listener is already covered by the jail
	// chown; this covers a listener started after launch, so it goes to the uid
	// the running CH has (chOwnerForRunningCH).
	chownForRunningCH(jailAPISock(sandboxID), volShareSocket(sandboxID))
}

// volShareStopListener closes the sandbox's share socket (its VM is down).
// Sessions stay: a memory resume on this host resumes them. A sandbox with
// an attachment is asked about even when this process never listened for
// it: the daemon may serve a socket an earlier agent asked for, of a VM that
// went while no agent ran.
func volShareStopListener(sandboxID string) {
	volSharesMu.Lock()
	was := volShareListening[sandboxID] || len(volShares[sandboxID]) > 0
	delete(volShareListening, sandboxID)
	volSharesMu.Unlock()
	c := volClient()
	if !was || c == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), volShareDaemonWait)
	defer cancel()
	if err := c.ShareUnlisten(ctx, volShareSocket(sandboxID)); err != nil {
		log.Printf("[host-agent] %s: stop node share socket: %v", sandboxID, err)
	}
}

// volShareSessionWait bounds how long a close waits for sessions to stop.
const volShareSessionWait = 5 * time.Second

// volShareColdBoot: a new VM for the sandbox, which no session can resume.
func volShareColdBoot(sandboxID string) {
	volShareEnd(vold.ShareCloseReq{Peer: volShareSocket(sandboxID)})
	volShareEnsureListener(sandboxID)
}

// volShareDropSandbox: the sandbox is gone. Its sessions end and its
// attachments leave the registry.
func volShareDropSandbox(sandboxID string) {
	volShareStopListener(sandboxID)
	volShareEnd(vold.ShareCloseReq{Peer: volShareSocket(sandboxID)})
	volShareSet(sandboxID, nil)
}

// Seams for tests: the guest verb and the wait for the replica's host mount.
var (
	volShareGuestFn = func(ctx context.Context, sandboxID string, r volGuestReq, timeout time.Duration) (volGuestResp, error) {
		return volGuestCall(ctx, sandboxID, r, timeout)
	}
	volShareReplicaReadyFn = volShareReplicaReady
	// volShareSharedfsReadyFn waits for a shared volume's client mount.
	volShareSharedfsReadyFn = sharedfsReady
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
	var err error
	if a.Kind == sharedfsKind {
		err = volShareSharedfsReadyFn(rctx, a.VolumeID)
	} else {
		err = volShareReplicaReadyFn(rctx, a.ReplicaID)
	}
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
		volShareEnd(vold.ShareCloseReq{Peer: volShareSocket(p.SandboxID), Attachment: p.AttachmentID})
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
	volShareEnd(vold.ShareCloseReq{Peer: volShareSocket(p.SandboxID), Attachment: p.AttachmentID})
	if len(volSharesOf(p.SandboxID)) == 0 {
		volShareStopListener(p.SandboxID)
	}
	return map[string]any{}, nil
}

// volShareReleaseRoot ends every session still served from a replica's
// mount before the replica closes: the control plane closes a replica only
// once none of its attachments is live, and a dormant session would keep
// the file system busy for a day. (The daemon's replica close does the same
// itself; this covers a daemon that answers the close before it unmounts.)
func volShareReleaseRoot(volumeID string) {
	if volumeID != "" {
		volShareEnd(vold.ShareCloseReq{Root: volShareRoot(volumeID)})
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
// restart: the registry, then the daemon's grants and sockets
// (volShareResync). The daemon kept serving through the restart, so each
// guest's relay is still alive and its remount does nothing; it still runs
// (off the startup path), for a daemon that did not survive and to report
// each attachment mounted.
func volShareStartup() {
	volShareLoad()
	volShareLoaded.Store(true)
	sharedfsKick()
	volShareResync()
}

// volShareResync gives the daemon the whole registry: every socket's grants,
// the socket of every running VM with an attachment, and then, off this
// path, each guest's mount. Run at agent startup and whenever the agent
// starts a new daemon, whose sessions all went with the old one: a relay
// that redials it is refused and aborts, and its remount replaces it.
func volShareResync() {
	volSharesMu.Lock()
	ids := make([]string, 0, len(volShares))
	for sid := range volShares {
		ids = append(ids, sid)
	}
	volSharesMu.Unlock()
	if err := volSharePush(context.Background()); err != nil && len(ids) > 0 {
		log.Printf("[host-agent] node shares: push grants to the volume daemon: %v", err)
	}
	sort.Strings(ids)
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
// change-log apply into the replica, vol_replica_local.go, or a stream
// apply, vol_seq.go). A no-op on a host that serves no share. Until the
// registry is read it is sent anyway: the daemon may still serve the guests
// an earlier agent left.
func volShareInvalidate(root string, rels []string) {
	if len(rels) == 0 {
		return
	}
	volSharesMu.Lock()
	none := len(volShares) == 0 && volShareLoaded.Load()
	volSharesMu.Unlock()
	c := volClient()
	if none || c == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := c.ShareChanged(ctx, root, rels); err != nil {
		log.Printf("[host-agent] node shares: host change notice for %s: %v", root, err)
	}
}

// volShareObserveOnce: one loop hears the daemon's hub for this process.
var volShareObserveOnce sync.Once

// volShareObserve hands o what guests change through the daemon's hub, for
// as long as this process runs: it follows the daemon the supervisor holds,
// and listens again whenever the stream ends (a new daemon, or one that
// restarted). What guests change while no stream is open is not heard; the
// replica's next commit carries it.
func volShareObserve(o nodefs.Observer) {
	volShareObserveOnce.Do(func() {
		go func() {
			defer guard("volShareObserve")
			var logged time.Time
			for {
				c := volClient()
				if c == nil {
					time.Sleep(250 * time.Millisecond)
					continue
				}
				start := time.Now()
				err := c.ShareObserve(context.Background(), nil, func(ev vold.ShareEvent) { o.Changed(ev.Root, ev.Path) })
				if time.Since(logged) > time.Minute {
					log.Printf("[host-agent] node shares: change stream from the volume daemon ended: %v", err)
					logged = time.Now()
				}
				if time.Since(start) < time.Second {
					time.Sleep(time.Second)
				}
			}
		}()
	})
}
