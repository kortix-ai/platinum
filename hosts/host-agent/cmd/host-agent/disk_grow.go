package main

// Live growth of a running sandbox's root disk (sandbox.grow_disk).
//
// A guest that fills its disk fails every write with ENOSPC, and the only way
// to more space was /resize, which needs a stopped sandbox and cold-boots it.
// Prod 2026-10-07: Kortix sessions on 40 GB disks sat at 100% while the in-VM
// self-heal freed 0 bytes, because the space was their own Docker images and
// package stores. Cloud Hypervisor grows an attached raw disk in place
// (resize-disk extends the sparse file and tells the guest), and ext4 grows
// while mounted, so the guest gets the space without a restart. Measured on
// dev: 20 -> 30 GiB in 7 ms (CH) + 73 ms (ext4); pause/resume, stop/start and
// a backup through the integrity gate all kept the new size.
//
// The guest must be able to grow its filesystem BEFORE the disk grows. One that
// cannot is refused with growDiskUnsupported, so nobody pays for a device they
// cannot use. A current agent grows ext4 itself (grow_rootfs, invm-agent
// growfs.go); an older baked agent falls back to the image's resize2fs.
// Idempotent: after the device has grown, a retry only grows the filesystem.

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// growDiskUnsupported starts every refusal the control plane must not retry.
// apps/api/src/diskGrow.ts GROW_UNSUPPORTED mirrors it byte for byte.
const growDiskUnsupported = "grow_disk unsupported: "

// growDiskLater starts a refusal that holds only until the sandbox's VM is
// started again: a root disk booted on a device too small for the size
// asked. apps/api/src/diskGrow.ts GROW_LATER mirrors it byte for byte.
const growDiskLater = "grow_disk later: "

// rootDiskGrowWireVersion is advertised as metadata.rootDiskGrowV. 1 = this
// agent grows a root-volume sandbox's disk live (growRootDisk) and boots
// one on the device size the control plane asks (VolMount.DeviceBytes).
const rootDiskGrowWireVersion = 1

func growSandboxDisk(sandboxID string, diskGb int) (map[string]any, error) {
	if diskGb < 1 || diskGb > 1024 {
		return nil, fmt.Errorf("grow_disk: diskGb %d out of range", diskGb)
	}
	// A stop, backup or snapshot owns the VM right now. Not a failure: the
	// control plane sends the grow again on a later pass.
	if sandboxBusyElsewhere(sandboxID) {
		return map[string]any{"deferred": "busy"}, nil
	}
	if volHasRootMount(sandboxID) {
		return growRootDisk(sandboxID, diskGb)
	}
	sock := filepath.Join(dataRoot, "vms", sandboxID, "api.sock")
	if findCHPidForSock(sock) <= 0 {
		return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	diskID, path, err := chRootDisk(sock)
	if err != nil {
		return nil, fmt.Errorf("grow_disk: %w", err)
	}
	fi, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("grow_disk: %w", err)
	}
	target := int64(diskGb) << 30
	// Before the guest is asked anything: its grow_rootfs probe resizes a
	// filesystem smaller than its device, and that is the step that fails.
	if sb, err := readExt4Superblock(path); err == nil {
		if why := onlineGrowJournalBlocker(sb, target); why != "" {
			return nil, errors.New(growDiskUnsupported + why)
		}
	}
	grow, err := guestFSGrower(sandboxID)
	if err != nil {
		return nil, err
	}
	t := time.Now()
	if fi.Size() < target {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, "ch-remote", "--api-socket", sock, "resize-disk",
			"--disk", diskID, "--size", strconv.FormatInt(target, 10)).CombinedOutput()
		if err != nil {
			return nil, fmt.Errorf("grow_disk: ch-remote resize-disk: %v: %s", err, strings.TrimSpace(string(out)))
		}
	}
	fsBytes, err := grow()
	if err != nil {
		return nil, fmt.Errorf("grow_disk: grow the guest filesystem: %w", err)
	}
	log.Printf("[host-agent] %s disk grown %d -> %d GiB live (fs %d bytes, %dms)",
		sandboxID, fi.Size()>>30, diskGb, fsBytes, time.Since(t).Milliseconds())
	return map[string]any{"diskGb": diskGb, "fromBytes": fi.Size(), "fsBytes": fsBytes}, nil
}

// growRootDisk grows a root-volume sandbox's filesystem live.
//
// Its device is a ublk disk served by vold, and a ublk disk cannot change
// size while it is live on the hosts' kernel 6.8 (UBLK_U_CMD_UPDATE_SIZE is
// 6.16+), so Cloud Hypervisor has nothing to resize. Instead the device is
// built bigger than the filesystem when the VM starts (vold
// VolMount.DeviceBytes: the extra space is holes, nothing is stored for it)
// and a grow is the guest's online ext4 grow, to exactly the size asked, into
// space the guest already sees. A VM that booted on a device smaller than the
// size asked (before this, or since its plan's cap rose) is refused with
// growDiskLater: its next start builds the device at the new size.
func growRootDisk(sandboxID string, diskGb int) (map[string]any, error) {
	sock := filepath.Join(dataRoot, "vms", sandboxID, "api.sock")
	if findCHPidForSock(sock) <= 0 {
		return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	_, path, err := chRootDisk(sock)
	if err != nil {
		return nil, fmt.Errorf("grow_disk: %w", err)
	}
	devBytes, err := blockDeviceBytes(path)
	if err != nil {
		return nil, fmt.Errorf("grow_disk: %w", err)
	}
	target := int64(diskGb) << 30
	if devBytes < target {
		return nil, fmt.Errorf("%sthe root disk started on a %d GB device; it grows to %d GB at its next start",
			growDiskLater, devBytes>>30, diskGb)
	}
	if sb, err := readExt4Superblock(path); err == nil {
		// Already there (a re-send after the grow landed, or a filesystem
		// the guest grew itself): ext4 never shrinks online, so asking would
		// only fail.
		if fsb := ext4FSBytes(sb); fsb >= target {
			return map[string]any{"diskGb": diskGb, "deviceBytes": devBytes, "fsBytes": fsb, "root": true}, nil
		}
		if why := onlineGrowJournalBlocker(sb, target); why != "" {
			return nil, errors.New(growDiskUnsupported + why)
		}
	}
	t := time.Now()
	fsBytes, err := growGuestRootFSTo(sandboxID, target)
	if err != nil {
		return nil, err
	}
	log.Printf("[host-agent] %s root disk filesystem grown to %d GiB live on its %d GiB device (fs %d bytes, %dms)",
		sandboxID, diskGb, devBytes>>30, fsBytes, time.Since(t).Milliseconds())
	return map[string]any{"diskGb": diskGb, "deviceBytes": devBytes, "fsBytes": fsBytes, "root": true}, nil
}

// ext4FSBytes is the filesystem's size by its superblock (blocks x block size).
func ext4FSBytes(sb ext4Superblock) int64 {
	le := binary.LittleEndian
	blocks := int64(le.Uint32(sb[0x04:]))
	if le.Uint32(sb[0x60:])&0x80 != 0 { // INCOMPAT_64BIT
		blocks |= int64(le.Uint32(sb[0x150:])) << 32
	}
	return blocks * sb.blockSize()
}

// blockDeviceBytes is the size of a block device (or file): the offset its end seeks to.
func blockDeviceBytes(path string) (int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	return f.Seek(0, io.SeekEnd)
}

// growGuestRootFSTo grows the guest's root ext4 to exactly targetBytes. A
// current agent does it itself (grow_rootfs_to); one from before answers
// "unknown op" and the image's resize2fs does it instead, with the size
// given: never grow_rootfs, which fills the whole (bigger) device.
func growGuestRootFSTo(sandboxID string, targetBytes int64) (int64, error) {
	r, err := guestCall(sandboxID, guestReq{Op: "grow_rootfs_to", Bytes: targetBytes}, time.Minute)
	if err != nil {
		return 0, fmt.Errorf("grow_disk: grow the guest filesystem: %w", err)
	}
	if r.OK {
		if r.Disk == nil {
			return 0, nil
		}
		return r.Disk.TotalBytes, nil
	}
	if !strings.Contains(r.Error, "unknown op") {
		return 0, errors.New(growDiskUnsupported + r.Error)
	}
	p, err := guestCall(sandboxID, guestReq{Op: "exec", Cmd: []string{"sh", "-c", "command -v resize2fs"}, TimeoutMs: 10000}, 15*time.Second)
	if err != nil {
		return 0, fmt.Errorf("grow_disk: probe: %w", err)
	}
	if p.ExitCode != 0 || p.Error != "" {
		return 0, errors.New(growDiskUnsupported + "the guest agent predates grow_rootfs_to and the image has no resize2fs")
	}
	x, err := guestCall(sandboxID, guestReq{Op: "exec", Cmd: resize2fsTo(targetBytes), TimeoutMs: 120000}, 2*time.Minute)
	if err != nil {
		return 0, fmt.Errorf("grow_disk: grow the guest filesystem: %w", err)
	}
	if x.ExitCode != 0 || x.Error != "" {
		return 0, fmt.Errorf("grow_disk: grow the guest filesystem: resize2fs exit %d: %s", x.ExitCode, strings.TrimSpace(x.Error+" "+lastLine(x.Stderr)))
	}
	return 0, nil // the next heartbeat reports the new size
}

// resize2fsTo is the guest command that grows /dev/vda's ext4 online to
// targetBytes (whole KiB; resize2fs reads a "K" suffix as KiB).
func resize2fsTo(targetBytes int64) []string {
	return []string{"resize2fs", "/dev/vda", strconv.FormatInt(targetBytes>>10, 10) + "K"}
}

// chRootDisk returns Cloud Hypervisor's id and path for the VM's root disk,
// which startVM always attaches first.
func chRootDisk(sock string) (id, path string, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ch-remote", "--api-socket", sock, "info").Output()
	if err != nil {
		return "", "", fmt.Errorf("ch-remote info: %w", err)
	}
	return parseCHRootDisk(out)
}

func parseCHRootDisk(info []byte) (id, path string, err error) {
	var v struct {
		Config struct {
			Disks []struct {
				ID   string `json:"id"`
				Path string `json:"path"`
			} `json:"disks"`
		} `json:"config"`
	}
	if err := json.Unmarshal(info, &v); err != nil {
		return "", "", fmt.Errorf("ch-remote info: %w", err)
	}
	if len(v.Config.Disks) == 0 || v.Config.Disks[0].ID == "" || v.Config.Disks[0].Path == "" {
		return "", "", errors.New("ch-remote info: no root disk")
	}
	return v.Config.Disks[0].ID, v.Config.Disks[0].Path, nil
}

// guestFSGrower returns how this guest grows its root filesystem online, or a
// growDiskUnsupported error when it cannot. The probe is the grow itself: at
// the device's current size it changes nothing.
func guestFSGrower(sandboxID string) (func() (int64, error), error) {
	viaAgent := func() (int64, error) {
		r, err := guestCall(sandboxID, guestReq{Op: "grow_rootfs"}, time.Minute)
		if err != nil {
			return 0, err
		}
		if !r.OK {
			return 0, &guestOpError{r.Error}
		}
		if r.Disk == nil {
			return 0, nil
		}
		return r.Disk.TotalBytes, nil
	}
	_, err := viaAgent()
	var opErr *guestOpError
	switch {
	case err == nil:
		return viaAgent, nil
	case !errors.As(err, &opErr):
		return nil, fmt.Errorf("grow_disk: probe: %w", err) // transport: retry later
	case !strings.Contains(opErr.msg, "unknown op"):
		return nil, errors.New(growDiskUnsupported + opErr.msg)
	}
	// An agent baked before grow_rootfs. The image's resize2fs grows online too.
	r, err := guestCall(sandboxID, guestReq{Op: "exec", Cmd: []string{"sh", "-c", "command -v resize2fs"}, TimeoutMs: 10000}, 15*time.Second)
	if err != nil {
		return nil, fmt.Errorf("grow_disk: probe: %w", err)
	}
	if r.ExitCode != 0 || r.Error != "" {
		return nil, errors.New(growDiskUnsupported + "the guest agent predates grow_rootfs and the image has no resize2fs")
	}
	return func() (int64, error) {
		r, err := guestCall(sandboxID, guestReq{Op: "exec", Cmd: []string{"resize2fs", "/dev/vda"}, TimeoutMs: 60000}, time.Minute)
		if err != nil {
			return 0, err
		}
		if r.ExitCode != 0 || r.Error != "" {
			return 0, fmt.Errorf("resize2fs exit %d: %s", r.ExitCode, strings.TrimSpace(r.Error+" "+lastLine(r.Stderr)))
		}
		return 0, nil // the next heartbeat reports the new size
	}, nil
}

type guestOpError struct{ msg string }

func (e *guestOpError) Error() string { return e.msg }

// guestCall sends one request to the in-VM agent and reads its reply.
func guestCall(sandboxID string, req guestReq, timeout time.Duration) (guestResp, error) {
	gate := guestGateFor(sandboxID)
	gate.enter()
	defer gate.leave()
	var r guestResp
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
	if err != nil {
		return r, err
	}
	defer conn.Close()
	if err := writeJSON(conn, req); err != nil {
		return r, err
	}
	err = readJSON(conn, &r, timeout)
	return r, err
}

// onlineGrowJournalBlocker says why the guest kernel cannot grow this ext4
// filesystem to targetBytes while it is mounted, or "" when it can (or when
// the superblock does not say). A journal too small for the resize makes the
// guest roll the grow back after the device has already grown (prod
// 2026-10-07, "JBD2: resize2fs wants too many credits credits:1028
// rsv_credits:0 max:1018"; rootfs_journal.go has the arithmetic), so the
// grow is refused before anything changes and nobody is billed for it. The
// cold boot of a /resize gives the filesystem a 64 MB journal.
//
// Kernel 6.8: ext4_flex_group_add starts one handle of
// 3 + 1 + DIV_ROUND_UP(groups in the batch, descriptors per block)
// + s_reserved_gdt_blocks credits. start_this_handle refuses more than
// j_max_transaction_buffers: a quarter of the journal, less the descriptor
// blocks a transaction needs (Ubuntu's 6.8.0-88 reported 1018 for a 4096-block
// journal). The batch is bounded here by every group the grow adds, and the
// overhead by 16-byte tags, so the estimate errs towards refusing.
func onlineGrowJournalBlocker(sb ext4Superblock, targetBytes int64) string {
	jb, ok := sb.journalBytes()
	bs := sb.blockSize()
	if !ok || bs == 0 {
		return ""
	}
	le := binary.LittleEndian
	perGroup := int64(le.Uint32(sb[0x20:]))
	blocks := int64(le.Uint32(sb[0x04:]))
	descSize := int64(32)
	if le.Uint32(sb[0x60:])&0x80 != 0 { // INCOMPAT_64BIT
		blocks |= int64(le.Uint32(sb[0x150:])) << 32
		if d := int64(le.Uint16(sb[0xFE:])); d >= 32 {
			descSize = d
		}
	}
	if perGroup <= 0 {
		return ""
	}
	added := ceilDiv(targetBytes/bs, perGroup) - ceilDiv(blocks, perGroup)
	if added <= 0 {
		return ""
	}
	if added > 16384 { // MAX_RESIZE_BG
		added = 16384
	}
	need := 3 + 1 + ceilDiv(added, bs/descSize) + int64(le.Uint16(sb[0xCE:]))
	quarter := jb / bs / 4
	allow := quarter - 1 - ceilDiv(quarter, (bs-48)/16)
	if need <= allow {
		return ""
	}
	return fmt.Sprintf("its root filesystem's %d MB journal is too small to grow it online "+
		"(the resize needs %d journal credits, the journal allows %d); a stopped resize "+
		"cold-boots it with a journal that can", jb>>20, need, allow)
}

func ceilDiv(a, b int64) int64 { return (a + b - 1) / b }
