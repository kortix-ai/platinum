package main

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volGuest drives the in-VM agent's vol_* verbs over the sandbox's vsock. It
// works from the volume daemon too: the jail dir is derived, not looked up.
type volGuest struct{}

type volGuestReq struct {
	// vol_mount of a read-only view, and vol_apply under it.
	View bool         `json:"view,omitempty"`
	Root string       `json:"root,omitempty"`
	Ops  []volApplyOp `json:"ops,omitempty"`

	Op        string `json:"op"`
	Serial    string `json:"serial,omitempty"`
	MountPath string `json:"mount_path,omitempty"`
	ReadOnly  bool   `json:"read_only,omitempty"`
	// vol_unmount: leave a read-only placeholder at MountPath (UnmountHold).
	Hold            bool `json:"hold,omitempty"`
	FreezeTimeoutMs int  `json:"freeze_timeout_ms,omitempty"`
	// vol_freeze: tag the freeze FreezeID, and keep a freeze of the volume
	// the guest already holds under that id (cap vol1.refreeze, see
	// Refreeze).
	Refreeze bool   `json:"refreeze,omitempty"`
	FreezeID string `json:"freeze_id,omitempty"`
	// agent_upgrade: the staged binary and its digest (platform_boot.go).
	// vol_rename (exec path): from Path to MountPath, chmod'ed to Mode.
	Mode   uint32 `json:"mode,omitempty"`
	Path   string `json:"path,omitempty"`
	SHA256 string `json:"sha256,omitempty"`
	// vol_share_mount / vol_share_unmount: the node attachment (vol_share.go).
	AttachmentID string `json:"attachment_id,omitempty"`
}

// volApplyOp is one file change vol_apply makes under a view path (see the
// in-VM agent's vol.go): rm, mkdir, symlink, rename a staged file over path,
// or sqlite: bring a SQLite database and its sidecars to a staged version.
type volApplyOp struct {
	Op      string `json:"op"`
	Path    string `json:"path"`
	From    string `json:"from,omitempty"`
	Target  string `json:"target,omitempty"`
	Mode    uint32 `json:"mode,omitempty"`
	UID     int    `json:"uid,omitempty"`
	GID     int    `json:"gid,omitempty"`
	MtimeNs int64  `json:"mtime_ns,omitempty"`

	// sqlite only (see the in-VM agent's volApplySQLite).
	Old     string  `json:"old,omitempty"`
	Sides   []int64 `json:"sides,omitempty"`
	Plain   bool    `json:"plain,omitempty"`
	Exact   bool    `json:"exact,omitempty"`
	Wal     string  `json:"wal,omitempty"`
	Journal string  `json:"journal,omitempty"`
}

type volGuestResp struct {
	// ViewPath: the private path behind a read-only view (vol_mount).
	ViewPath string `json:"view_path,omitempty"`
	// Results: one per vol_apply op, "" when it was done.
	Results []string `json:"results,omitempty"`

	OK      bool          `json:"ok"`
	Error   string        `json:"error,omitempty"`
	Stderr  string        `json:"stderr,omitempty"`
	Holders []vold.Holder `json:"holders,omitempty"`
	Device  string        `json:"device,omitempty"`
	Caps    []string      `json:"caps,omitempty"`
	// agent_info: the digest of the binary the guest is running.
	ImageSHA256 string `json:"image_sha256,omitempty"`
}

func volGuestCall(ctx context.Context, sandboxID string, r volGuestReq, timeout time.Duration) (volGuestResp, error) {
	var out volGuestResp
	if dl, ok := ctx.Deadline(); ok && time.Until(dl) < timeout {
		timeout = time.Until(dl)
	}
	if timeout <= 0 {
		return out, context.DeadlineExceeded
	}
	jail := filepath.Join(dataRoot, "vms", sandboxID)
	dial := 3 * time.Second
	if timeout < dial {
		dial = timeout
	}
	conn, err := dialGuestVsock(jail, guestPort, dial)
	if err != nil {
		return out, err
	}
	defer conn.Close()
	if err := writeJSON(conn, r); err != nil {
		return out, err
	}
	if err := readJSON(conn, &out, timeout); err != nil {
		return out, err
	}
	return out, nil
}

func volGuestErr(op string, r volGuestResp) error {
	if r.Error == "busy" {
		return &vold.CodedError{Code: "volume_busy", Msg: "there are open files preventing the operation", Holders: r.Holders}
	}
	return fmt.Errorf("guest %s: %s %s", op, r.Error, r.Stderr)
}

// Caps is what the guest can do with volumes: its agent's own caps, plus the
// exec path's (vol_legacy.go) when its agent has no volume verbs.
func (g volGuest) Caps(ctx context.Context, sandboxID string) ([]string, error) {
	caps, err := g.nativeCaps(ctx, sandboxID)
	if err != nil || slices.Contains(caps, vold.GuestCap) || !legacyVolEnabled() {
		return caps, err
	}
	return withExecCaps(caps), nil
}

// nativeCaps is what the guest's agent itself reports.
func (volGuest) nativeCaps(ctx context.Context, sandboxID string) ([]string, error) {
	if vold.IsReplicaOwner(sandboxID) {
		// A node replica's verbs run on this host (vol_replica_local.go),
		// replace_file and stage_files included.
		return []string{vold.GuestCap, volGuestStageCap}, nil
	}
	r, err := volGuestCall(ctx, sandboxID, volGuestReq{Op: "agent_info"}, 3*time.Second)
	if err != nil {
		return nil, err
	}
	if !r.OK {
		// Only an agent too old for agent_info is evidence of no vol verbs.
		// Any other refusal says nothing about the template, and a negative
		// recorded from it would refuse volumes on it for every sandbox.
		if strings.HasPrefix(r.Error, "unknown op") {
			return []string{}, nil
		}
		return nil, fmt.Errorf("guest agent_info: %s", r.Error)
	}
	if r.Caps == nil {
		return []string{}, nil
	}
	return r.Caps, nil
}

func (volGuest) Freeze(ctx context.Context, sandboxID, serial string, hold time.Duration) error {
	return volGuestFreeze(ctx, sandboxID, volGuestReq{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: int(hold.Milliseconds())})
}

// Refreeze is Freeze tagged id that keeps a freeze the guest already holds
// of the volume under id, its watchdog re-armed for hold (cap
// vol1.refreeze).
func (volGuest) Refreeze(ctx context.Context, sandboxID, serial string, hold time.Duration, id string) error {
	return volGuestFreeze(ctx, sandboxID, volGuestReq{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: int(hold.Milliseconds()), Refreeze: true, FreezeID: id})
}

func volGuestFreeze(ctx context.Context, sandboxID string, req volGuestReq) error {
	r, err := volGuestVerb(ctx, sandboxID, req, vold.GuestFreezeTimeout)
	if err != nil {
		return err
	}
	if !r.OK {
		return volGuestErr("vol_freeze", r)
	}
	return nil
}

// Thaw waits 5 s for the guest, or until ctx's deadline when that is later:
// a thaw after a freeze that timed out waits in the guest for that freeze.
func (volGuest) Thaw(ctx context.Context, sandboxID, serial string) error {
	timeout := 5 * time.Second
	if dl, ok := ctx.Deadline(); ok && time.Until(dl) > timeout {
		timeout = time.Until(dl)
	}
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_thaw", Serial: serial}, timeout)
	if err != nil {
		return err
	}
	if !r.OK {
		return volGuestErr("vol_thaw", r)
	}
	return nil
}

func (volGuest) Mount(ctx context.Context, sandboxID string, m vold.GuestMountReq) (string, error) {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_mount", Serial: m.Serial, MountPath: m.MountPath, ReadOnly: m.ReadOnly, View: m.View}, 20*time.Second)
	if err != nil {
		return "", err
	}
	if !r.OK {
		if ce := volMountPathErr(r); ce != nil {
			return "", ce
		}
		return "", volGuestErr("vol_mount", r)
	}
	return r.Device, nil
}

// volMountPathErr turns the guest's refusals of the mount PATH into coded
// errors: the path is the caller's to change, so they are 4xx on the API,
// not an unavailable service. Nil for any other failure.
func volMountPathErr(r volGuestResp) *vold.CodedError {
	if r.Error != "mount_failed" && r.Error != "bad_request" {
		return nil
	}
	d := strings.TrimSpace(r.Stderr)
	switch {
	case strings.Contains(d, "is already a mount point"), strings.Contains(d, "overlaps volume"):
		return &vold.CodedError{Code: "mount_path_in_use", Msg: d}
	case strings.Contains(d, "exists and is not a directory"):
		return &vold.CodedError{Code: "mount_path_not_directory", Msg: d}
	case r.Error == "bad_request" && strings.HasPrefix(d, "mount_path"):
		return &vold.CodedError{Code: "mount_path_invalid", Msg: d}
	}
	return nil
}

func (g volGuest) Unmount(ctx context.Context, sandboxID, serial, mountPath string) ([]vold.Holder, error) {
	return g.unmount(ctx, volGuestReq{Op: "vol_unmount", Serial: serial, MountPath: mountPath}, sandboxID)
}

// UnmountHold is Unmount for a pull: the volume comes back at mountPath, so
// the guest leaves a read-only placeholder there meanwhile. A write to the
// path then fails instead of landing on the root disk under the mount
// point, where the remount would hide it from every commit. A guest agent
// that predates holds ignores the field and unmounts as before.
func (g volGuest) UnmountHold(ctx context.Context, sandboxID, serial, mountPath string) ([]vold.Holder, error) {
	return g.unmount(ctx, volGuestReq{Op: "vol_unmount", Serial: serial, MountPath: mountPath, Hold: true}, sandboxID)
}

func (volGuest) unmount(ctx context.Context, req volGuestReq, sandboxID string) ([]vold.Holder, error) {
	r, err := volGuestVerb(ctx, sandboxID, req, 30*time.Second)
	if err != nil {
		return nil, err
	}
	if !r.OK {
		return r.Holders, volGuestErr("vol_unmount", r)
	}
	return nil, nil
}

func (volGuest) Busy(ctx context.Context, sandboxID, serial string) ([]vold.Holder, error) {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_busy", Serial: serial}, 15*time.Second)
	if err != nil {
		return nil, err
	}
	if !r.OK {
		return nil, volGuestErr("vol_busy", r)
	}
	return r.Holders, nil
}

// Sync asks the guest to syncfs the volume's filesystem (guest cap
// vol1.sync): its dirty pages reach the device without a freeze.
func (volGuest) Sync(ctx context.Context, sandboxID, serial string) error {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_sync", Serial: serial}, 10*time.Second)
	if err != nil {
		return err
	}
	if !r.OK {
		return volGuestErr("vol_sync", r)
	}
	return nil
}

// MountView is Mount that also returns the view path when the guest shows
// the mount as a read-only view ("" when it mounted the disk in place: a view
// was not asked for, or the guest's agent predates views).
func (volGuest) MountView(ctx context.Context, sandboxID string, m vold.GuestMountReq) (dev, view string, err error) {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_mount", Serial: m.Serial, MountPath: m.MountPath, ReadOnly: m.ReadOnly, View: m.View}, 20*time.Second)
	if err != nil {
		return "", "", err
	}
	if !r.OK {
		return "", "", volGuestErr("vol_mount", r)
	}
	return r.Device, r.ViewPath, nil
}

// Apply runs file changes under a view path, in order. It returns one result
// per op: "" when done, else the guest's reason.
func (volGuest) Apply(ctx context.Context, sandboxID, root string, ops []volApplyOp) ([]string, error) {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_apply", Root: root, Ops: ops}, 60*time.Second)
	if err != nil {
		return nil, err
	}
	if !r.OK {
		return nil, volGuestErr("vol_apply", r)
	}
	if len(r.Results) != len(ops) {
		return nil, fmt.Errorf("guest vol_apply: %d results for %d ops", len(r.Results), len(ops))
	}
	return r.Results, nil
}

// volGuestMountReq is the guest mount of a mount on its device: a read-only
// drive-mode mount is a view when its device takes writes.
func volGuestMountReq(mountPath string, readOnly, view bool, d vold.Device) vold.GuestMountReq {
	return vold.GuestMountReq{Serial: d.Serial, MountPath: mountPath, ReadOnly: readOnly, View: readOnly && view && !d.ReadOnly}
}
