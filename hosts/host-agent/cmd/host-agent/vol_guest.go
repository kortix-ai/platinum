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
	Op              string `json:"op"`
	Serial          string `json:"serial,omitempty"`
	MountPath       string `json:"mount_path,omitempty"`
	ReadOnly        bool   `json:"read_only,omitempty"`
	FreezeTimeoutMs int    `json:"freeze_timeout_ms,omitempty"`
	// agent_upgrade: the staged binary and its digest (platform_boot.go).
	// vol_rename (exec path): from Path to MountPath, chmod'ed to Mode.
	Mode   uint32 `json:"mode,omitempty"`
	Path   string `json:"path,omitempty"`
	SHA256 string `json:"sha256,omitempty"`
}

type volGuestResp struct {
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
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_freeze", Serial: serial, FreezeTimeoutMs: int(hold.Milliseconds())}, 10*time.Second)
	if err != nil {
		return err
	}
	if !r.OK {
		return volGuestErr("vol_freeze", r)
	}
	return nil
}

func (volGuest) Thaw(ctx context.Context, sandboxID, serial string) error {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_thaw", Serial: serial}, 5*time.Second)
	if err != nil {
		return err
	}
	if !r.OK {
		return volGuestErr("vol_thaw", r)
	}
	return nil
}

func (volGuest) Mount(ctx context.Context, sandboxID string, m vold.GuestMountReq) (string, error) {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_mount", Serial: m.Serial, MountPath: m.MountPath, ReadOnly: m.ReadOnly}, 20*time.Second)
	if err != nil {
		return "", err
	}
	if !r.OK {
		return "", volGuestErr("vol_mount", r)
	}
	return r.Device, nil
}

func (volGuest) Unmount(ctx context.Context, sandboxID, serial, mountPath string) ([]vold.Holder, error) {
	r, err := volGuestVerb(ctx, sandboxID, volGuestReq{Op: "vol_unmount", Serial: serial, MountPath: mountPath}, 30*time.Second)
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
