//go:build linux

package vold

// Node replicas: one read/write mount of a volume per host that no VM
// attaches. Its ublk device is mounted by the host kernel (ext4, the options
// a guest mounts a volume with) at <MntRoot>/<volumeId>/mnt, and later phases
// serve that directory to the host's sandboxes. Everything else is an
// ordinary mount generation of this daemon: mount id = replica id,
// generation = replica epoch, and a reserved owner id (ReplicaOwner) in
// place of the sandbox id, so commits, fencing, recovery and the reports to
// the control plane run as they do for any mount. Where a mount's commit
// would freeze its guest, a replica's freezes the host filesystem
// (hostGuest: syncfs, then FIFREEZE / FITHAW, bounded and always thawed).
//
// The mount lives in the host's mount namespace, so it outlives the daemon
// process: a daemon restart or handoff quiesces the device (IO waits) and the
// next daemon recovers the device and re-adopts the mount from the replica's
// state file (replica.json) instead of opening it again.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// ReplicaOwnerPrefix starts the owner id a replica's mount carries where a
// mount carries its sandbox id. No sandbox id has a colon.
const ReplicaOwnerPrefix = "replica:"

// ReplicaOwner is the owner id of a replica's mount.
func ReplicaOwner(replicaID string) string { return ReplicaOwnerPrefix + replicaID }

// IsReplicaOwner reports whether a mount's sandbox id is a replica's owner id.
func IsReplicaOwner(sandboxID string) bool { return strings.HasPrefix(sandboxID, ReplicaOwnerPrefix) }

// replica reports whether the mount is a node replica's.
func (m *Mount) replica() bool { return IsReplicaOwner(m.st.SandboxID) }

// guest is what the mount's commits freeze: the VM's agent, or for a
// replica the host filesystem.
func (m *Mount) guest() Guest {
	if m.replica() {
		if rs := m.d.replicas.Load(); rs != nil {
			return rs.guest
		}
		return nil
	}
	return m.d.guest()
}

// ReplicaSpec is volume.replica.open's payload ("replica"). Commit,
// BaseCommitID, S3Prefix and Policy have VolMount's shapes.
type ReplicaSpec struct {
	ReplicaID    string    `json:"replicaId"`
	VolumeID     string    `json:"volumeId"`
	OrgID        string    `json:"orgId"`
	Epoch        int       `json:"epoch"`
	Commit       CommitRef `json:"commit"`
	BaseCommitID string    `json:"baseCommitId"`
	S3Prefix     string    `json:"s3Prefix"`
	Policy       Policy    `json:"policy"`
}

// ReplicaInfo is a replica as the open and the listing report it.
type ReplicaInfo struct {
	ReplicaID  string `json:"replicaId"`
	VolumeID   string `json:"volumeId"`
	Epoch      int    `json:"epoch"`
	Mountpoint string `json:"mountpoint"`
	// MountedCommitID is the commit the replica opened at; BaseCommitID the
	// one its committed state equals now.
	MountedCommitID string `json:"mountedCommitId"`
	BaseCommitID    string `json:"baseCommitId,omitempty"`
	// Mounted: the host filesystem is mounted at Mountpoint.
	Mounted      bool   `json:"mounted"`
	MountID      string `json:"mountId"`
	Generation   int    `json:"generation"`
	DirtyBytes   int64  `json:"dirtyBytes"`
	LastCommitID string `json:"lastCommitId,omitempty"`
}

// ReplicaCloseReq is volume.replica.close's payload. Commit=false drops what
// was not committed.
type ReplicaCloseReq struct {
	ReplicaID string `json:"replicaId"`
	Epoch     int    `json:"epoch"`
	Commit    bool   `json:"commit"`
}

// ReplicaCloseResult is volume.replica.close's result: the final commit, or
// nil when none ran (commit=false, or nothing was open).
type ReplicaCloseResult struct {
	Commit *CommitResult `json:"commit"`
}

// ErrReplicasDisabled: this daemon did not set node replicas up.
var ErrReplicasDisabled = &CodedError{Code: "replica_unsupported", Msg: "node replicas are not enabled on this host"}

func errReplicaFenced(id string, epoch, cur int) error {
	return &CodedError{Code: "replica_fenced", Msg: fmt.Sprintf("replica %s: epoch %d is stale (this host is at epoch %d)", id, epoch, cur)}
}

// ReplicaFS is what a replica needs of the host kernel. Freeze may block for
// as long as the filesystem's writeback takes; the caller bounds it.
type ReplicaFS interface {
	// PrepareRoot makes root a private mount, so the replicas mounted under
	// it are never copied into another mount namespace.
	PrepareRoot(root string) error
	Mount(source, target string) error
	// Unmount unmounts target; nil when nothing is mounted there.
	Unmount(target string, detach bool) error
	// MountedDev is the device of the filesystem mounted at target.
	MountedDev(target string) (dev uint64, mounted bool, err error)
	// Syncfs, Freeze and Thaw act on the filesystem at target only when it
	// is device dev: a mountpoint whose replica went away is a directory of
	// the host's own filesystem, and freezing that would stall the host.
	Syncfs(target string, dev uint64) error
	Freeze(target string, dev uint64) error
	// Thaw is nil when the filesystem was not frozen.
	Thaw(target string, dev uint64) error
}

// ReplicaConfig sets node replicas up (Daemon.EnableReplicas).
type ReplicaConfig struct {
	// Dir holds each replica's pseudo-jail: <Dir>/<volumeId>/ with the
	// device node (vol/), replica.json and fence.json.
	Dir string
	// MntRoot holds the host mountpoints: <MntRoot>/<volumeId>/mnt.
	MntRoot string
	// FS is the host kernel (HostReplicaFS) unless a test sets it.
	FS ReplicaFS
	// FreezeTimeout bounds one FIFREEZE and one syncfs (default 10 s).
	FreezeTimeout time.Duration
}

const (
	replicaStateFile = "replica.json"
	replicaFenceFile = "fence.json"
)

// replicaState is replica.json.
type replicaState struct {
	ReplicaID  string    `json:"replicaId"`
	VolumeID   string    `json:"volumeId"`
	OrgID      string    `json:"orgId"`
	Epoch      int       `json:"epoch"`
	Mountpoint string    `json:"mountpoint"`
	OpenedAt   time.Time `json:"openedAt"`
}

// replicaFence is fence.json: the newest epoch of a replica this host closed
// or replaced. An open or close at that epoch or before is stale.
type replicaFence struct {
	ReplicaID string `json:"replicaId"`
	Epoch     int    `json:"epoch"`
}

type replica struct {
	st      replicaState
	mounted bool   // the host filesystem is mounted (under replicaSet.mu)
	dev     uint64 // its device, once mounted
}

type replicaSet struct {
	d     *Daemon
	cfg   ReplicaConfig
	fs    ReplicaFS
	fz    *hostFreezer
	guest *hostGuest

	// ready is closed once EnableReplicas has re-adopted what an earlier
	// daemon left: no open or close runs before that.
	ready chan struct{}

	mu     sync.Mutex
	byVol  map[string]*replica
	owners map[string]*replica
	// volOps serialises the opens and closes of one volume (lockVolume);
	// those of other volumes run beside them, so one replica's final commit
	// upload holds up only its own volume.
	volOps map[string]*volOp
	// opening maps the replica id of an OpenReplica holding its volume's
	// lock to that volume, so a close of the replica finds the lock before
	// the open registers it (lockReplica).
	opening map[string]string
}

// volOp is one volume's open/close lock; refs counts its holders and
// waiters, and the entry goes when the last of them is done.
type volOp struct {
	mu   sync.Mutex
	refs int
}

// What the opens and closes of different volumes share, now that they run at
// once, and what keeps each safe without a host-wide lock:
//   - byVol, owners, volOps, opening and a replica's mounted/dev: rs.mu.
//   - replica.json, fence.json (<Dir>/<volumeId>/), the mountpoint
//     (<MntRoot>/<volumeId>/mnt) and its removal: per volume, so under that
//     volume's lock. fenceFor reads other volumes' fences, which are only
//     ever replaced whole (writeFileSynced renames).
//   - the mount and its ublk device: Daemon.Open gates each generation
//     itself and allocates devices for sandbox mounts opened at once already.
//   - host mounts under MntRoot: different targets; PrepareRoot ran once in
//     EnableReplicas. Freezes: hostFreezer.mu, per mountpoint.
//   - share sessions ended by an unmount (Shares.CloseRoot): the hub's lock.
//   - re-adoption after a restart: ready, which every open and close waits
//     for. A close interrupted by a crash leaves its state file, and adopt
//     finishes it (m.closed) exactly as before: a volume's close still runs
//     its steps in the same order under its own lock.
//   - shutdown and handoff never took the host-wide lock (Shutdown quiesces
//     the mounts through their freezeMu), so nothing waits on it there.

// lockVolume takes the volume's open/close lock and returns its release.
func (rs *replicaSet) lockVolume(volumeID string) func() {
	rs.mu.Lock()
	o := rs.volOps[volumeID]
	if o == nil {
		o = &volOp{}
		rs.volOps[volumeID] = o
	}
	o.refs++
	rs.mu.Unlock()
	o.mu.Lock()
	return func() {
		o.mu.Unlock()
		rs.mu.Lock()
		if o.refs--; o.refs == 0 {
			delete(rs.volOps, volumeID)
		}
		rs.mu.Unlock()
	}
}

// volumeOf is the volume of a replica registered here or being opened.
func (rs *replicaSet) volumeOf(replicaID string) string {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	if v, ok := rs.opening[replicaID]; ok {
		return v
	}
	for _, r := range rs.byVol {
		if r.st.ReplicaID == replicaID {
			return r.st.VolumeID
		}
	}
	return ""
}

// lockReplica takes the lock of the volume a close's replica belongs to, as
// the host-wide lock did for it: an open of the replica in progress (its
// retire of an older epoch included) is waited for. An empty volume means
// the replica is neither registered nor being opened; the release is then a
// no-op.
func (rs *replicaSet) lockReplica(replicaID string) (string, func()) {
	for {
		vol := rs.volumeOf(replicaID)
		if vol == "" {
			return "", func() {}
		}
		unlock := rs.lockVolume(vol)
		if rs.volumeOf(replicaID) == vol {
			return vol, unlock
		}
		unlock() // closed (or moved) while this waited: look again
	}
}

// EnableReplicas sets node replicas up and re-adopts the replicas an earlier
// daemon mounted. Call it after Recover, which brings their devices back.
func (d *Daemon) EnableReplicas(cfg ReplicaConfig) error {
	if d.replicas.Load() != nil {
		return nil
	}
	if cfg.Dir == "" || cfg.MntRoot == "" {
		return errors.New("vold replicas: a state dir and a mount root are required")
	}
	if cfg.FS == nil {
		fs, err := HostReplicaFS()
		if err != nil {
			return err
		}
		cfg.FS = fs
	}
	if cfg.FreezeTimeout <= 0 {
		cfg.FreezeTimeout = 10 * time.Second
	}
	for _, dir := range []string{cfg.Dir, cfg.MntRoot} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	if err := cfg.FS.PrepareRoot(cfg.MntRoot); err != nil {
		return fmt.Errorf("vold replicas: %w", err)
	}
	rs := &replicaSet{d: d, cfg: cfg, fs: cfg.FS, ready: make(chan struct{}), byVol: map[string]*replica{}, owners: map[string]*replica{},
		volOps: map[string]*volOp{}, opening: map[string]string{}}
	rs.fz = newHostFreezer(cfg.FS, cfg.FreezeTimeout)
	rs.guest = &hostGuest{rs: rs}
	defer close(rs.ready)
	// Published before the re-adoption: a recovered replica's commit that
	// runs meanwhile finds it unregistered and retries, and an open or close
	// waits for ready.
	d.replicas.Store(rs)
	ents, _ := os.ReadDir(cfg.Dir)
	n := 0
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(cfg.Dir, e.Name(), replicaStateFile))
		if err != nil {
			continue // fence only
		}
		var st replicaState
		if err := json.Unmarshal(b, &st); err != nil || st.VolumeID != e.Name() {
			log.Printf("[vold] replica %s: unreadable %s (%v); dropping it", e.Name(), replicaStateFile, err)
			_ = os.Remove(filepath.Join(cfg.Dir, e.Name(), replicaStateFile))
			continue
		}
		if rs.adopt(st) {
			n++
		}
	}
	log.Printf("[vold] node replicas enabled (%s); re-adopted %d", cfg.MntRoot, n)
	return nil
}

// replicaSet returns the replica set, or ErrReplicasDisabled.
func (d *Daemon) replicaSet() (*replicaSet, error) {
	rs := d.replicas.Load()
	if rs == nil {
		return nil, ErrReplicasDisabled
	}
	return rs, nil
}

func (rs *replicaSet) dir(volumeID string) string { return filepath.Join(rs.cfg.Dir, volumeID) }

func (rs *replicaSet) mountpoint(volumeID string) string {
	return filepath.Join(rs.cfg.MntRoot, volumeID, "mnt")
}

func (rs *replicaSet) saveState(st replicaState) error {
	if err := os.MkdirAll(rs.dir(st.VolumeID), 0o700); err != nil {
		return err
	}
	b, err := json.Marshal(st)
	if err != nil {
		return err
	}
	return writeFileSynced(filepath.Join(rs.dir(st.VolumeID), replicaStateFile), b)
}

func (rs *replicaSet) dropState(volumeID string) {
	_ = os.Remove(filepath.Join(rs.dir(volumeID), replicaStateFile))
}

func (rs *replicaSet) readFence(volumeID string) *replicaFence {
	b, err := os.ReadFile(filepath.Join(rs.dir(volumeID), replicaFenceFile))
	if err != nil {
		return nil
	}
	var f replicaFence
	if json.Unmarshal(b, &f) != nil {
		return nil
	}
	return &f
}

// fenceFor finds a replica's fence when only its id is known.
func (rs *replicaSet) fenceFor(replicaID string) *replicaFence {
	ents, _ := os.ReadDir(rs.cfg.Dir)
	for _, e := range ents {
		if f := rs.readFence(e.Name()); f != nil && f.ReplicaID == replicaID {
			return f
		}
	}
	return nil
}

func (rs *replicaSet) writeFence(st replicaState) {
	if f := rs.readFence(st.VolumeID); f != nil && f.ReplicaID == st.ReplicaID && f.Epoch >= st.Epoch {
		return
	}
	b, _ := json.Marshal(replicaFence{ReplicaID: st.ReplicaID, Epoch: st.Epoch})
	if err := os.MkdirAll(rs.dir(st.VolumeID), 0o700); err == nil {
		err = writeFileSynced(filepath.Join(rs.dir(st.VolumeID), replicaFenceFile), b)
		if err != nil {
			log.Printf("[vold] replica %s: write fence: %v", st.ReplicaID, err)
		}
	}
}

func (rs *replicaSet) register(r *replica) {
	rs.mu.Lock()
	rs.byVol[r.st.VolumeID] = r
	rs.owners[ReplicaOwner(r.st.ReplicaID)] = r
	rs.mu.Unlock()
}

func (rs *replicaSet) unregister(r *replica) {
	rs.mu.Lock()
	if rs.byVol[r.st.VolumeID] == r {
		delete(rs.byVol, r.st.VolumeID)
	}
	if rs.owners[ReplicaOwner(r.st.ReplicaID)] == r {
		delete(rs.owners, ReplicaOwner(r.st.ReplicaID))
	}
	rs.mu.Unlock()
}

func (rs *replicaSet) byReplica(id string) *replica {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	for _, r := range rs.byVol {
		if r.st.ReplicaID == id {
			return r
		}
	}
	return nil
}

func (rs *replicaSet) setMounted(r *replica, v bool, dev uint64) {
	rs.mu.Lock()
	r.mounted, r.dev = v, dev
	rs.mu.Unlock()
}

// adopt takes back a replica an earlier daemon mounted. It runs before ready
// is closed, so no open or close runs beside it.
func (rs *replicaSet) adopt(st replicaState) bool {
	m, ok := rs.d.GetGen(st.ReplicaID, st.Epoch)
	if !ok {
		if _, err := os.Stat(filepath.Join(rs.d.mountDir(st.ReplicaID, st.Epoch), "state.json")); err == nil {
			// Its device did not come back this time (Recover logged why),
			// but its overlays are there: the next open of this epoch
			// reopens them. Until then nothing may write to the old mount.
			log.Printf("[vold] replica %s/e%d: its mount did not recover; waiting for the next open", st.ReplicaID, st.Epoch)
			rs.detachStale(st.Mountpoint)
			rs.register(&replica{st: st})
			return false
		}
		// Gone with a host restart (Recover reported it lost) or closed
		// before the state file went: nothing left to serve.
		log.Printf("[vold] replica %s/e%d: no mount behind it any more; dropping it", st.ReplicaID, st.Epoch)
		rs.detachStale(st.Mountpoint)
		rs.dropState(st.VolumeID)
		return false
	}
	r := &replica{st: st}
	if m.closed.Load() {
		// A close that stopped before it removed the state file.
		log.Printf("[vold] replica %s/e%d: finishing an interrupted close", st.ReplicaID, st.Epoch)
		rs.detachStale(st.Mountpoint)
		rs.writeFence(st)
		rs.dropState(st.VolumeID)
		return false
	}
	rs.register(r)
	// A daemon killed inside a commit's freeze left the filesystem frozen,
	// and the watchdog that would have thawed it went with that daemon.
	if err := rs.fs.Thaw(st.Mountpoint, unix.Mkdev(m.Device().Major, m.Device().Minor)); err != nil {
		log.Printf("[vold] replica %s: thaw after a daemon restart: %v", st.ReplicaID, err)
	}
	if err := rs.ensureMounted(r, m); err != nil {
		log.Printf("[vold] replica %s/e%d: re-adopt: %v", st.ReplicaID, st.Epoch, err)
		rs.d.alert("vold.replica_readopt", err, map[string]string{"replicaId": st.ReplicaID, "volumeId": st.VolumeID})
		return false
	}
	return true
}

// detachStale lazily unmounts whatever is mounted at mp.
func (rs *replicaSet) detachStale(mp string) {
	if mp == "" {
		return
	}
	if dev, mounted, err := rs.fs.MountedDev(mp); err == nil && mounted {
		_ = rs.fs.Thaw(mp, dev)
		if err := rs.fs.Unmount(mp, true); err != nil {
			log.Printf("[vold] replica: detach stale mount %s: %v", mp, err)
		}
	}
}

// ensureMounted mounts the replica's device at its mountpoint, unless it is
// mounted there already.
func (rs *replicaSet) ensureMounted(r *replica, m *Mount) error {
	mp := r.st.Mountpoint
	dv := m.Device()
	want := unix.Mkdev(dv.Major, dv.Minor)
	dev, mounted, err := rs.fs.MountedDev(mp)
	if err != nil {
		return err
	}
	if mounted && dev == want {
		rs.setMounted(r, true, want)
		return nil
	}
	if mounted {
		// The device was re-created (recovery failed): the old mount
		// fails every IO now. The overlays have the data; the new device
		// mounts it again (replaying the journal).
		log.Printf("[vold] replica %s: %s is mounted from another device (%d:%d); remounting", r.st.ReplicaID, mp, unix.Major(dev), unix.Minor(dev))
		_ = rs.fs.Thaw(mp, dev)
		if err := rs.fs.Unmount(mp, true); err != nil {
			return fmt.Errorf("detach the stale mount at %s: %w", mp, err)
		}
	}
	if err := os.MkdirAll(mp, 0o700); err != nil {
		return err
	}
	src := dv.NodePath
	if src == "" {
		src = fmt.Sprintf("/dev/ublkb%d", dv.DevID)
	}
	if err := rs.fs.Mount(src, mp); err != nil {
		return &CodedError{Code: "mount_failed", Msg: err.Error()}
	}
	// What the kernel says is mounted there now, not what was asked for.
	got, mounted, err := rs.fs.MountedDev(mp)
	if err != nil || !mounted || got != want {
		_ = rs.fs.Unmount(mp, true)
		return &CodedError{Code: "mount_failed", Msg: fmt.Sprintf("%s is not mounted from the replica's device after its mount (%v)", mp, err)}
	}
	rs.setMounted(r, true, want)
	return nil
}

func (rs *replicaSet) mountSpec(st replicaState, spec ReplicaSpec) MountSpec {
	return MountSpec{
		VolMount: VolMount{MountID: st.ReplicaID, VolumeID: st.VolumeID, OrgID: st.OrgID, MountPath: st.Mountpoint,
			Generation: st.Epoch, Commit: spec.Commit, BaseCommitID: spec.BaseCommitID, S3Prefix: spec.S3Prefix, Policy: spec.Policy},
		SandboxID: ReplicaOwner(st.ReplicaID),
		JailDir:   rs.dir(st.VolumeID),
	}
}

func (rs *replicaSet) info(r *replica, m *Mount) ReplicaInfo {
	rs.mu.Lock()
	ri := ReplicaInfo{ReplicaID: r.st.ReplicaID, VolumeID: r.st.VolumeID, Epoch: r.st.Epoch, Mountpoint: r.st.Mountpoint,
		Mounted: r.mounted, MountID: r.st.ReplicaID, Generation: r.st.Epoch}
	rs.mu.Unlock()
	if m != nil {
		mi := m.Info()
		ri.MountedCommitID, ri.BaseCommitID = mi.Mounted.CommitID, mi.BaseRef.CommitID
		ri.DirtyBytes, ri.LastCommitID = mi.DirtyBytes, mi.LastCommitID
	}
	return ri
}

func validReplicaSpec(s ReplicaSpec) error {
	if err := validID(s.ReplicaID); err != nil {
		return err
	}
	if err := validID(s.VolumeID); err != nil {
		return err
	}
	if s.OrgID == "" || s.Epoch <= 0 {
		return errors.New("vold replica: orgId and a positive epoch are required")
	}
	return nil
}

// OpenReplica opens (or returns, for the same replica and epoch) the
// replica's mount and mounts its filesystem on the host. A replica of the
// volume at a newer epoch, or one this host closed at that epoch or later,
// refuses it as replica_fenced; an older epoch of the same replica is
// replaced (its uncommitted writes keep committing as a closed mount's).
func (d *Daemon) OpenReplica(ctx context.Context, spec ReplicaSpec) (ReplicaInfo, error) {
	rs, err := d.replicaSet()
	if err != nil {
		return ReplicaInfo{}, err
	}
	if err := validReplicaSpec(spec); err != nil {
		return ReplicaInfo{}, err
	}
	<-rs.ready
	// One open or close of this volume at a time: two opens of it, or an open
	// beside its own close, never interleave. Other volumes' run meanwhile.
	unlock := rs.lockVolume(spec.VolumeID)
	defer unlock()
	rs.mu.Lock()
	rs.opening[spec.ReplicaID] = spec.VolumeID
	rs.mu.Unlock()
	defer func() {
		rs.mu.Lock()
		if rs.opening[spec.ReplicaID] == spec.VolumeID {
			delete(rs.opening, spec.ReplicaID)
		}
		rs.mu.Unlock()
	}()
	if f := rs.readFence(spec.VolumeID); f != nil && f.ReplicaID == spec.ReplicaID && spec.Epoch <= f.Epoch {
		return ReplicaInfo{}, errReplicaFenced(spec.ReplicaID, spec.Epoch, f.Epoch)
	}
	rs.mu.Lock()
	cur := rs.byVol[spec.VolumeID]
	rs.mu.Unlock()
	if cur != nil {
		switch {
		case cur.st.ReplicaID != spec.ReplicaID:
			return ReplicaInfo{}, &CodedError{Code: "replica_conflict", Msg: fmt.Sprintf("volume %s already has replica %s on this host", spec.VolumeID, cur.st.ReplicaID)}
		case spec.Epoch < cur.st.Epoch:
			return ReplicaInfo{}, errReplicaFenced(spec.ReplicaID, spec.Epoch, cur.st.Epoch)
		case spec.Epoch > cur.st.Epoch:
			rs.retire(ctx, cur)
			cur = nil
		}
	}
	st := replicaState{ReplicaID: spec.ReplicaID, VolumeID: spec.VolumeID, OrgID: spec.OrgID, Epoch: spec.Epoch,
		Mountpoint: rs.mountpoint(spec.VolumeID), OpenedAt: time.Now().UTC()}
	fresh := cur == nil
	if fresh {
		// Before the device exists: a daemon that dies after it finds the
		// replica and re-adopts it.
		if err := rs.saveState(st); err != nil {
			return ReplicaInfo{}, err
		}
		rs.detachStale(st.Mountpoint)
	} else {
		st = cur.st
	}
	m, err := d.Open(ctx, rs.mountSpec(st, spec))
	if err != nil {
		if fresh {
			rs.dropState(st.VolumeID)
		}
		return ReplicaInfo{}, err
	}
	r := cur
	if fresh {
		r = &replica{st: st}
		rs.register(r)
	}
	if err := rs.ensureMounted(r, m); err != nil {
		if fresh {
			// Nothing but the failed mount touched the device.
			rs.unregister(r)
			if cerr := m.Close(ctx, CloseOpts{Discard: true}); cerr != nil {
				log.Printf("[vold] replica %s: close after a failed mount: %v", st.ReplicaID, cerr)
			}
			rs.dropState(st.VolumeID)
		}
		return ReplicaInfo{}, err
	}
	if fresh {
		log.Printf("[vold] replica %s/e%d of %s mounted at %s (commit %s)", st.ReplicaID, st.Epoch, st.VolumeID, st.Mountpoint, spec.Commit.CommitID)
	}
	return rs.info(r, m), nil
}

// unmount unmounts the replica's filesystem with no freeze running (the
// mount's freezeMu held when it has one). A busy filesystem stays mounted
// unless detach is set.
func (rs *replicaSet) unmount(r *replica, m *Mount, detach bool) error {
	// No attachment of the replica is live any more (the control plane
	// closes it after its last; a retired epoch has none): end the share
	// sessions still holding its root, dormant ones included, or the
	// unmount is refused as busy.
	if sh := rs.d.shares; sh != nil && r.st.Mountpoint != "" {
		sh.CloseRoot(r.st.Mountpoint, 5*time.Second)
	}
	if m != nil {
		m.freezeMu.Lock()
		defer m.freezeMu.Unlock()
	}
	mp := r.st.Mountpoint
	dev, mounted, err := rs.fs.MountedDev(mp)
	if err == nil && !mounted {
		rs.setMounted(r, false, 0)
		return nil
	}
	if err == nil {
		_ = rs.fz.Thaw(mp, dev)
	}
	err = rs.fs.Unmount(mp, false)
	if err != nil && detach {
		log.Printf("[vold] replica %s: unmount %s: %v; detaching it", r.st.ReplicaID, mp, err)
		err = rs.fs.Unmount(mp, true)
	}
	if err != nil {
		if errors.Is(err, syscall.EBUSY) {
			return &CodedError{Code: "volume_busy", Msg: fmt.Sprintf("the replica's filesystem at %s is in use", mp), Retryable: true}
		}
		return err
	}
	rs.setMounted(r, false, 0)
	return nil
}

// retire replaces a replica epoch by a newer one: unmounted (detached when
// busy) and closed without a commit of its own, its uncommitted writes keep
// retrying as a closed mount's do. Callers hold the volume's lock.
func (rs *replicaSet) retire(ctx context.Context, r *replica) {
	m, ok := rs.d.GetGen(r.st.ReplicaID, r.st.Epoch)
	if !ok {
		m = nil
	}
	log.Printf("[vold] replica %s: epoch %d replaced", r.st.ReplicaID, r.st.Epoch)
	if err := rs.unmount(r, m, true); err != nil {
		log.Printf("[vold] replica %s/e%d: unmount: %v", r.st.ReplicaID, r.st.Epoch, err)
	}
	rs.unregister(r)
	if m != nil {
		if err := m.Close(ctx, CloseOpts{}); err != nil {
			log.Printf("[vold] replica %s/e%d: close: %v", r.st.ReplicaID, r.st.Epoch, err)
		}
	}
	rs.writeFence(r.st)
	rs.dropState(r.st.VolumeID)
	rs.removeMountpoint(r.st.Mountpoint)
}

func (rs *replicaSet) removeMountpoint(mp string) {
	if mp == "" {
		return
	}
	if _, mounted, err := rs.fs.MountedDev(mp); err == nil && !mounted {
		_ = os.Remove(mp)
		_ = os.Remove(filepath.Dir(mp))
	}
}

// CloseReplica unmounts the replica's filesystem, commits what it holds
// (unless commit is false: then it is dropped) and closes its device. A
// busy filesystem refuses the close (volume_busy, retryable) and stays as
// it was. A final commit that fails still closes the replica: its overlays
// keep retrying as any closed mount's do, and the error says so. A replica
// not open here closes as a no-op; an older epoch than this host's is
// refused (replica_fenced), and a newer one retires this host's epoch.
func (d *Daemon) CloseReplica(ctx context.Context, req ReplicaCloseReq) (ReplicaCloseResult, error) {
	rs, err := d.replicaSet()
	if err != nil {
		return ReplicaCloseResult{}, err
	}
	if err := validID(req.ReplicaID); err != nil || req.Epoch <= 0 {
		return ReplicaCloseResult{}, errors.New("vold replica close: replicaId and a positive epoch are required")
	}
	<-rs.ready
	// The replica's volume lock, held to the end: the final commit upload
	// below holds up an open of this volume only, never another volume's.
	vol, unlock := rs.lockReplica(req.ReplicaID)
	defer unlock()
	var r *replica
	if vol != "" {
		r = rs.byReplica(req.ReplicaID)
	}
	if r == nil {
		if f := rs.fenceFor(req.ReplicaID); f != nil && req.Epoch < f.Epoch {
			return ReplicaCloseResult{}, errReplicaFenced(req.ReplicaID, req.Epoch, f.Epoch)
		}
		return ReplicaCloseResult{}, nil
	}
	switch {
	case req.Epoch < r.st.Epoch:
		return ReplicaCloseResult{}, errReplicaFenced(req.ReplicaID, req.Epoch, r.st.Epoch)
	case req.Epoch > r.st.Epoch:
		rs.retire(ctx, r)
		return ReplicaCloseResult{}, nil
	}
	m, ok := d.GetGen(r.st.ReplicaID, r.st.Epoch)
	if !ok {
		m = nil
	}
	if err := rs.unmount(r, m, false); err != nil {
		return ReplicaCloseResult{}, err
	}
	var res *CommitResult
	var cerr error
	if m != nil && !m.closed.Load() {
		if req.Commit {
			// Unmounted, the filesystem is clean on the device: the epoch
			// needs neither a freeze nor a journal replay.
			cr, err := m.Commit(ctx, nil, CommitOpts{Reason: "final", Unmounted: true})
			if err == nil {
				res = &cr
			} else {
				cerr = err
			}
		}
		if err := m.Close(ctx, CloseOpts{Discard: !req.Commit}); err != nil {
			log.Printf("[vold] replica %s/e%d: close: %v", r.st.ReplicaID, r.st.Epoch, err)
		}
	}
	rs.unregister(r)
	rs.writeFence(r.st)
	rs.dropState(r.st.VolumeID)
	rs.removeMountpoint(r.st.Mountpoint)
	if cerr != nil {
		log.Printf("[vold] replica %s/e%d: final commit: %v (its overlays keep retrying)", r.st.ReplicaID, r.st.Epoch, cerr)
		var ce *CodedError
		if errors.As(cerr, &ce) {
			return ReplicaCloseResult{}, cerr
		}
		return ReplicaCloseResult{}, &CodedError{Code: "commit_failed", Msg: "the replica closed; its final commit keeps retrying: " + cerr.Error(), Retryable: true}
	}
	return ReplicaCloseResult{Commit: res}, nil
}

// Replicas lists the replicas this host holds.
func (d *Daemon) Replicas() ([]ReplicaInfo, error) {
	rs, err := d.replicaSet()
	if err != nil {
		return nil, err
	}
	rs.mu.Lock()
	rr := make([]*replica, 0, len(rs.byVol))
	for _, r := range rs.byVol {
		rr = append(rr, r)
	}
	rs.mu.Unlock()
	out := make([]ReplicaInfo, 0, len(rr))
	for _, r := range rr {
		m, _ := d.GetGen(r.st.ReplicaID, r.st.Epoch)
		out = append(out, rs.info(r, m))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].VolumeID < out[j].VolumeID })
	return out, nil
}

// thawAll thaws every replica filesystem a freeze still holds.
func (rs *replicaSet) thawAll() {
	rs.fz.thawAll()
}

// ---- the host filesystem as a replica mount's "guest" ----

// hostGuest is the Guest of replica mounts: their filesystem is the host's.
type hostGuest struct{ rs *replicaSet }

var errReplicaNotHere = errors.New("vold replica: not registered on this host")

func (g *hostGuest) target(owner string) (string, uint64, bool, error) {
	g.rs.mu.Lock()
	defer g.rs.mu.Unlock()
	r := g.rs.owners[owner]
	if r == nil {
		return "", 0, false, errReplicaNotHere
	}
	return r.st.Mountpoint, r.dev, r.mounted, nil
}

func (g *hostGuest) Caps(_ context.Context, owner string) ([]string, error) {
	if _, _, _, err := g.target(owner); err != nil {
		return nil, err
	}
	return []string{GuestCap, GuestSyncCap}, nil
}

// Sync writes the filesystem's dirty data back. An unmounted replica's
// filesystem has nothing in flight: it is all on the device.
func (g *hostGuest) Sync(ctx context.Context, owner, _ string) error {
	mp, dev, mounted, err := g.target(owner)
	if err != nil || !mounted {
		return err
	}
	return g.rs.fz.Sync(ctx, mp, dev)
}

func (g *hostGuest) Freeze(ctx context.Context, owner, _ string, hold time.Duration) error {
	mp, dev, mounted, err := g.target(owner)
	if err != nil || !mounted {
		return err
	}
	return g.rs.fz.Freeze(ctx, mp, dev, hold)
}

func (g *hostGuest) Thaw(_ context.Context, owner, _ string) error {
	mp, dev, mounted, err := g.target(owner)
	if err != nil || !mounted {
		return err
	}
	return g.rs.fz.Thaw(mp, dev)
}

func (g *hostGuest) Mount(context.Context, string, GuestMountReq) (string, error) {
	return "", errors.New("vold replica: mounted by the daemon, not through a guest")
}

func (g *hostGuest) Unmount(context.Context, string, string, string) ([]Holder, error) {
	return nil, errors.New("vold replica: unmounted by its close")
}

func (g *hostGuest) Busy(context.Context, string, string) ([]Holder, error) { return nil, nil }

// ---- bounded host freezes ----

// hostFreezer freezes host filesystems for commits. A freeze is bounded: a
// FIFREEZE that does not return in time fails the commit, and is thawed the
// moment it does return; a frozen filesystem is thawed by a watchdog after
// its hold if no thaw came. A host filesystem is never left frozen.
type hostFreezer struct {
	fs      ReplicaFS
	timeout time.Duration

	mu       sync.Mutex
	frozen   map[string]*freezeTok
	inflight map[string]chan struct{} // closed once the FIFREEZE returned (and any late thaw ran)
}

// freezeTok is one freeze; the watchdog compares pointers, so one that
// outlives its freeze never thaws a later one.
type freezeTok struct {
	at  time.Time
	dev uint64
}

func newHostFreezer(fs ReplicaFS, timeout time.Duration) *hostFreezer {
	return &hostFreezer{fs: fs, timeout: timeout, frozen: map[string]*freezeTok{}, inflight: map[string]chan struct{}{}}
}

func (z *hostFreezer) Freeze(ctx context.Context, mp string, dev uint64, hold time.Duration) error {
	if hold <= 0 || hold > PauseFreezeHold {
		hold = PauseFreezeHold
	}
	z.mu.Lock()
	if ch := z.inflight[mp]; ch != nil {
		// A FIFREEZE that outlived its timeout has not returned yet.
		z.mu.Unlock()
		select {
		case <-ch:
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(z.timeout):
			return fmt.Errorf("an earlier FIFREEZE of %s has not returned", mp)
		}
		z.mu.Lock()
		if z.inflight[mp] != nil {
			z.mu.Unlock()
			return fmt.Errorf("another freeze of %s is in flight", mp)
		}
	}
	if z.frozen[mp] != nil {
		z.mu.Unlock()
		return fmt.Errorf("%s is frozen already", mp)
	}
	done := make(chan struct{})
	z.inflight[mp] = done
	z.mu.Unlock()

	res := make(chan error, 1)
	go func() { res <- z.fs.Freeze(mp, dev) }()
	t := time.NewTimer(z.timeout)
	defer t.Stop()
	var why error
	select {
	case err := <-res:
		z.mu.Lock()
		delete(z.inflight, mp)
		if err == nil {
			tok := &freezeTok{at: time.Now(), dev: dev}
			z.frozen[mp] = tok
			time.AfterFunc(hold, func() { z.watchdog(mp, tok, hold) })
		}
		close(done)
		z.mu.Unlock()
		if err != nil {
			return fmt.Errorf("FIFREEZE %s: %w", mp, err)
		}
		return nil
	case <-t.C:
		why = fmt.Errorf("FIFREEZE %s did not return within %s", mp, z.timeout)
	case <-ctx.Done():
		why = fmt.Errorf("FIFREEZE %s: %w", mp, ctx.Err())
	}
	// The ioctl still runs; whenever it returns, the filesystem is thawed.
	go func() {
		if err := <-res; err == nil {
			if terr := z.thaw(mp, dev); terr != nil {
				log.Printf("[vold] replica: THAW FAILED for %s after a late FIFREEZE: %v — writes to it will block", mp, terr)
			} else {
				log.Printf("[vold] replica: thawed %s after a FIFREEZE that outlived its timeout", mp)
			}
		}
		z.mu.Lock()
		delete(z.inflight, mp)
		close(done)
		z.mu.Unlock()
	}()
	return why
}

func (z *hostFreezer) watchdog(mp string, tok *freezeTok, hold time.Duration) {
	z.mu.Lock()
	if z.frozen[mp] != tok {
		z.mu.Unlock()
		return
	}
	delete(z.frozen, mp)
	z.mu.Unlock()
	if err := z.thaw(mp, tok.dev); err != nil {
		log.Printf("[vold] replica: WATCHDOG THAW FAILED for %s after %s: %v — writes to it will block", mp, hold, err)
		return
	}
	log.Printf("[vold] replica: watchdog thawed %s after %s — the commit never thawed it", mp, hold)
}

// Thaw ends a freeze of mp; nil when it was not frozen.
func (z *hostFreezer) Thaw(mp string, dev uint64) error {
	z.mu.Lock()
	delete(z.frozen, mp)
	z.mu.Unlock()
	return z.thaw(mp, dev)
}

// thaw issues FITHAW, retrying a few times: a failed thaw is the one failure
// a host filesystem must not be left in.
func (z *hostFreezer) thaw(mp string, dev uint64) error {
	var err error
	for i := 0; i < 5; i++ {
		if err = z.fs.Thaw(mp, dev); err == nil {
			return nil
		}
		time.Sleep(time.Duration(i+1) * 10 * time.Millisecond)
	}
	return err
}

// Sync runs syncfs on mp, bounded like a freeze (an unfinished syncfs only
// keeps writing back; the freeze that follows still runs).
func (z *hostFreezer) Sync(ctx context.Context, mp string, dev uint64) error {
	res := make(chan error, 1)
	go func() { res <- z.fs.Syncfs(mp, dev) }()
	t := time.NewTimer(z.timeout)
	defer t.Stop()
	select {
	case err := <-res:
		return err
	case <-t.C:
		return fmt.Errorf("syncfs %s did not return within %s", mp, z.timeout)
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (z *hostFreezer) thawAll() {
	z.mu.Lock()
	toks := z.frozen
	z.frozen = map[string]*freezeTok{}
	z.mu.Unlock()
	for mp, tok := range toks {
		if err := z.thaw(mp, tok.dev); err != nil {
			log.Printf("[vold] replica: thaw %s: %v", mp, err)
		}
	}
}

// ---- the host kernel ----

// FIFREEZE and FITHAW (linux/fs.h: _IOWR('X', 119, int), _IOWR('X', 120, int)).
const (
	fiFreeze = 0xC0045877
	fiThaw   = 0xC0045878
)

// replicaMountFlags are a guest's volume mount flags (noatime, nodev,
// nosuid) plus noexec: nothing on the host runs from a volume.
const replicaMountFlags = unix.MS_NOATIME | unix.MS_NODEV | unix.MS_NOSUID | unix.MS_NOEXEC

// replicaMountData: freed blocks reach the daemon as discards, as a guest's do.
const replicaMountData = "discard"

type hostReplicaFS struct{}

// HostReplicaFS is the host kernel's side of node replicas: it needs root
// and ext4.
func HostReplicaFS() (ReplicaFS, error) {
	if os.Geteuid() != 0 {
		return nil, errors.New("vold replicas: mounting needs root")
	}
	b, err := os.ReadFile("/proc/filesystems")
	if err != nil {
		return nil, err
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(strings.TrimPrefix(l, "nodev")) == "ext4" {
			return hostReplicaFS{}, nil
		}
	}
	return nil, errors.New("vold replicas: the host kernel has no ext4")
}

func (fs hostReplicaFS) PrepareRoot(root string) error {
	if _, mounted, err := fs.MountedDev(root); err != nil {
		return err
	} else if !mounted {
		if err := unix.Mount(root, root, "", unix.MS_BIND, ""); err != nil {
			return fmt.Errorf("bind %s: %w", root, err)
		}
	}
	if err := unix.Mount("", root, "", unix.MS_PRIVATE, ""); err != nil {
		return fmt.Errorf("make %s private: %w", root, err)
	}
	return nil
}

func (hostReplicaFS) Mount(source, target string) error {
	if err := unix.Mount(source, target, "ext4", replicaMountFlags, replicaMountData); err != nil {
		return fmt.Errorf("mount %s on %s: %w", source, target, err)
	}
	return nil
}

func (hostReplicaFS) Unmount(target string, detach bool) error {
	flags := 0
	if detach {
		flags = unix.MNT_DETACH
	}
	err := unix.Unmount(target, flags)
	if errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOENT) {
		return nil // not a mount point
	}
	return err
}

func (hostReplicaFS) MountedDev(target string) (uint64, bool, error) {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return 0, false, err
	}
	defer f.Close()
	return mountedDevIn(bufio.NewScanner(f), filepath.Clean(target))
}

// mountedDevIn finds the topmost mount at target in a mountinfo listing.
func mountedDevIn(sc *bufio.Scanner, target string) (uint64, bool, error) {
	var dev uint64
	found := false
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) < 5 || unescapeMountinfo(f[4]) != target {
			continue
		}
		maj, min, ok := strings.Cut(f[2], ":")
		if !ok {
			continue
		}
		a, err1 := strconv.ParseUint(maj, 10, 32)
		b, err2 := strconv.ParseUint(min, 10, 32)
		if err1 != nil || err2 != nil {
			continue
		}
		dev, found = unix.Mkdev(uint32(a), uint32(b)), true
	}
	return dev, found, sc.Err()
}

// unescapeMountinfo undoes mountinfo's octal escapes (\040 for a space).
func unescapeMountinfo(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '\\' && i+4 <= len(s) {
			if n, err := strconv.ParseUint(s[i+1:i+4], 8, 8); err == nil {
				b.WriteByte(byte(n))
				i += 3
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// errNotReplicaFS refuses an operation on a mountpoint that does not hold
// the replica's filesystem.
var errNotReplicaFS = errors.New("not the replica's filesystem")

// openReplicaFS opens target, checking that it is the root of device dev.
func openReplicaFS(target string, dev uint64) (*os.File, error) {
	f, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	var st unix.Stat_t
	if err := unix.Fstat(int(f.Fd()), &st); err != nil {
		f.Close()
		return nil, err
	}
	if uint64(st.Dev) != dev {
		f.Close()
		return nil, fmt.Errorf("%s: %w (device %d:%d)", target, errNotReplicaFS, unix.Major(uint64(st.Dev)), unix.Minor(uint64(st.Dev)))
	}
	return f, nil
}

func (hostReplicaFS) Syncfs(target string, dev uint64) error {
	f, err := openReplicaFS(target, dev)
	if err != nil {
		return err
	}
	defer f.Close()
	return unix.Syncfs(int(f.Fd()))
}

func (hostReplicaFS) Freeze(target string, dev uint64) error {
	f, err := openReplicaFS(target, dev)
	if err != nil {
		return err
	}
	defer f.Close()
	return unix.IoctlSetInt(int(f.Fd()), fiFreeze, 0)
}

func (hostReplicaFS) Thaw(target string, dev uint64) error {
	f, err := openReplicaFS(target, dev)
	if errors.Is(err, errNotReplicaFS) || errors.Is(err, os.ErrNotExist) {
		return nil // not mounted there: nothing of the replica's to thaw
	}
	if err != nil {
		return err
	}
	defer f.Close()
	if err := unix.IoctlSetInt(int(f.Fd()), fiThaw, 0); err != nil && !errors.Is(err, unix.EINVAL) {
		return err // EINVAL: not frozen
	}
	return nil
}
