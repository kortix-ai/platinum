//go:build linux

package vold

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// DiscardResult is what a discard dropped. Found: the generation had state
// on this host. DroppedBytes and DroppedBlocks are its unsaved writes (4 KiB
// units written or zeroed since its last commit, and the 1 MiB blocks they
// lie in) for a mount the daemon held; for one it never loaded (its
// recovery failed) they are what its overlay files held on disk, and
// DroppedBlocks is 0. DeviceFailing: its device is still held by a VM; the
// device is failed (its I/O errors) and the directory goes once the VM lets
// go of it.
type DiscardResult struct {
	Found         bool   `json:"found"`
	Loaded        bool   `json:"loaded"`
	Generation    int    `json:"generation"`
	DroppedBytes  int64  `json:"droppedBytes"`
	DroppedBlocks int64  `json:"droppedBlocks"`
	LastCommitID  string `json:"lastCommitId,omitempty"`
	DeviceFailing bool   `json:"deviceFailing,omitempty"`
}

// ErrMountAttached refuses a discard of a mount whose device a VM still
// uses: its guest would lose its disk under it. It is detached first (a
// detach without a commit drops the same writes and unmounts in the guest).
var ErrMountAttached = coded("mount_attached", "the mount is attached to a running VM; detach it without a commit instead")

// Discard drops one generation of a mount and every write it holds that no
// commit saved: an operator's way out for a mount whose commit can not land
// (it would otherwise retry for as long as the host keeps it) and for one
// whose state the daemon could not load. A mount the daemon holds must be
// closed (its VM down or detached); its commit loop stops (a try in flight
// ends first) and its files go. One the daemon does not hold (its recovery
// failed) is removed from the disk, its device failed first if a VM still
// holds one. The control plane, not the daemon, ends the mount's row.
func (d *Daemon) Discard(ctx context.Context, mountID string, gen int, reason string) (DiscardResult, error) {
	if err := validID(mountID); err != nil {
		return DiscardResult{}, err
	}
	if gen <= 0 {
		return DiscardResult{}, fmt.Errorf("vold discard: a generation is required")
	}
	key := mountKey(mountID, gen)
	release, err := d.lockOpen(ctx, key) // no Open of the generation runs meanwhile
	if err != nil {
		return DiscardResult{}, err
	}
	defer release()
	res := DiscardResult{Generation: gen}
	if m, ok := d.GetGen(mountID, gen); ok {
		if m.reopened.Load() {
			return res, ErrReopening
		}
		if !m.closed.Load() {
			return res, ErrMountAttached
		}
		res.Found, res.Loaded = true, true
		// The loop first: a try in flight ends before the footprint is read,
		// and nothing starts another.
		if m.stopOnce != nil { // a Mount the daemon serves runs its loop
			m.stopLoop()
		}
		res.DroppedBytes, res.DroppedBlocks = m.unsavedFootprint()
		st := m.snapshotState()
		res.LastCommitID = st.LastCommitID
		if res.LastCommitID == "" {
			res.LastCommitID = st.BaseCommitID
		}
		d.retire(m)
		d.logDiscard(key, st.VolumeID, res, reason)
		return res, nil
	}
	dir := d.mountDir(mountID, gen)
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		return res, nil
	} else if err != nil {
		return res, err
	}
	res.Found = true
	res.DroppedBytes = overlayBytes(dir)
	var st mountState
	if b, err := os.ReadFile(filepath.Join(dir, "state.json")); err == nil && json.Unmarshal(b, &st) == nil {
		res.LastCommitID = st.LastCommitID
		if res.LastCommitID == "" {
			res.LastCommitID = st.BaseCommitID
		}
	} else {
		st.DevID = -1
	}
	if st.DevID >= 0 && st.BootID == d.bootID {
		if _, err := ublkGetInfo(st.DevID); err == nil {
			// A VM may still hold the device: it is failed (as an
			// unrecovered mount's is) and the directory goes once it is
			// gone. The marker keeps a restart from reviving it meanwhile.
			cause := "discarded by an operator: " + reason
			if err := writeFileDurable(filepath.Join(dir, unrecoveredMarker), []byte(cause)); err != nil {
				return res, fmt.Errorf("vold discard %s: mark: %w", key, err)
			}
			res.DeviceFailing = true
			d.retiring.Add(1)
			go func() {
				defer d.retiring.Done()
				if d.failDevice(key, st.DevID) {
					_ = os.RemoveAll(dir)
					removeMountParentIfEmpty(filepath.Dir(dir))
				}
			}()
			d.logDiscard(key, st.VolumeID, res, reason)
			return res, nil
		}
	}
	if err := os.RemoveAll(dir); err != nil {
		return res, fmt.Errorf("vold discard %s: %w", key, err)
	}
	removeMountParentIfEmpty(filepath.Dir(dir))
	d.logDiscard(key, st.VolumeID, res, reason)
	return res, nil
}

func (d *Daemon) logDiscard(key, volumeID string, res DiscardResult, reason string) {
	log.Printf("[vold] %s: discarded by an operator (%s): %d unsaved bytes in %d blocks since commit %s are dropped (loaded=%v deviceFailing=%v)",
		key, reason, res.DroppedBytes, res.DroppedBlocks, res.LastCommitID, res.Loaded, res.DeviceFailing)
	id, gen, _ := strings.Cut(key, "/")
	d.alert("vold.mount_discarded", fmt.Errorf("mount %s generation %s of volume %s was discarded by an operator (%s); %d unsaved bytes since commit %s are dropped",
		id, strings.TrimPrefix(gen, "g"), volumeID, reason, res.DroppedBytes, res.LastCommitID),
		map[string]string{"mountId": id, "volumeId": volumeID, "generation": strings.TrimPrefix(gen, "g")})
}

// overlayBytes is what a generation's epoch overlays hold on disk.
func overlayBytes(dir string) int64 {
	ovls, _ := filepath.Glob(filepath.Join(dir, "epoch-*.ovl"))
	var n int64
	for _, p := range ovls {
		var st unix.Stat_t
		if unix.Stat(p, &st) == nil {
			n += st.Blocks * 512
		}
	}
	return n
}
