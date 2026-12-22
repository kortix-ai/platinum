package main

// The guest kernel's whole module tree, as one read-only disk per VM.
//
// A template carries only the modules a guest needs to reach the host (vsock,
// virtiofs). Running dockerd, podman, k3s or wireguard needs many more —
// bridge, veth, overlay, nf_tables, ip_vs — and baking the 150 MB tree into
// every template that might want one is not acceptable. So the host builds its
// canonical tree into a squashfs once and attaches it read-only with serial
// pt-kmod; the guest agent mounts it and loads what a workload asks the kernel
// for (invm-agent modprobe.go). A sandbox that never loads a module pays one
// idle virtio-blk device; the host page cache holds one copy for every VM.
//
// A memory snapshot names this file, and a stopped sandbox can resume on any
// host, so every host must hold the same bytes under the same name. The build
// is reproducible (mksquashfs -reproducible, fixed times, owners and modes) from
// a tree that is identical fleet-wide (verified 2026-10-06: 6,488 files, one
// content hash, on all 5 prod, the US and both dev hosts), and the name carries
// the content hash: a host whose build differs holds a different name, and a
// resume naming a file this host lacks cold-boots instead (loadAndResumeLocked).
// Images are never deleted, because old snapshots keep naming them.
//
// The disk is attached unless PT_GUEST_KMOD=0. Every host builds the image at
// start, before it takes a guest, so a snapshot taken with the disk finds it on
// every host. It was opt-in (=1) until every lane ran with it (2026-10-07:
// both dev hosts, the 5 EU prod hosts and the US host); on by default, a new
// host cannot come up as the one host whose guests lose Docker. =0 is the kill
// switch.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
)

const guestKmodSerial = "pt-kmod"

// guestKmodImage is the image this host attaches; "" until one is built.
var guestKmodImage atomic.Value

func guestKmodDir() string { return filepath.Join(dataRoot, "templates", "_kernel") }

// guestKmodDiskSpec is the CH --disk spec for the module disk, or "" when it
// is switched off or this host has no image.
func guestKmodDiskSpec() string {
	path, _ := guestKmodImage.Load().(string)
	if os.Getenv("PT_GUEST_KMOD") == "0" || path == "" {
		return ""
	}
	return fmt.Sprintf("path=%s,readonly=on,image_type=raw,num_queues=1,serial=%s", path, guestKmodSerial)
}

// ensureGuestKmodImage finds or builds this host's image for kver and makes it
// the one guestKmodDiskSpec attaches. kmod-<kver>.current names the image, so
// only the first start after a kernel change pays for a build.
func ensureGuestKmodImage(kver string) (string, error) {
	dir := guestKmodDir()
	current := filepath.Join(dir, "kmod-"+kver+".current")
	if b, err := os.ReadFile(current); err == nil {
		path := filepath.Join(dir, strings.TrimSpace(string(b)))
		if _, err := os.Stat(path); err == nil {
			guestKmodImage.Store(path)
			return path, nil
		}
	}
	tmp := filepath.Join(dir, ".kmod-"+kver+".sqfs.tmp")
	_ = os.Remove(tmp)
	defer os.Remove(tmp)
	src := filepath.Join(dir, "modules", kver)
	if !canonicalModsComplete(src) {
		return "", fmt.Errorf("guest modules for %s are not staged at %s", kver, src)
	}
	// Uncompressed: the modules are already .ko.zst, and the guest then needs
	// no squashfs decompressor at all.
	out, err := exec.Command("mksquashfs", src, tmp, "-noappend", "-reproducible", "-no-compression",
		"-no-xattrs", "-all-root", "-root-mode", "755", "-mkfs-time", "0", "-all-time", "0",
		"-quiet", "-no-progress").CombinedOutput()
	if err != nil {
		return "", fmt.Errorf("mksquashfs %s: %w (%s)", src, err, lastLine(string(out)))
	}
	sum, err := fileSHA256(tmp)
	if err != nil {
		return "", err
	}
	name := "kmod-" + kver + "-" + sum[:16] + ".sqfs"
	path := filepath.Join(dir, name)
	if _, err := os.Stat(path); err != nil {
		if err := os.Rename(tmp, path); err != nil {
			return "", err
		}
	}
	if err := os.WriteFile(current+".tmp", []byte(name+"\n"), 0o644); err != nil {
		return "", err
	}
	if err := os.Rename(current+".tmp", current); err != nil {
		return "", err
	}
	guestKmodImage.Store(path)
	return path, nil
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// guestKmodDiskMissing names a module image a snapshot config attaches that
// this host does not hold, or "" when there is none. CH cannot restore a VM
// without its disks, and no other image may stand in: the guest's page cache
// already holds blocks of the one it booted with.
func guestKmodDiskMissing(cfgPath string) string {
	b, err := readFileInJailCapped(filepath.Dir(cfgPath), filepath.Base(cfgPath), 4<<20)
	if err != nil {
		return ""
	}
	var cfg struct {
		Disks []struct {
			Path string `json:"path"`
		} `json:"disks"`
	}
	if json.Unmarshal(b, &cfg) != nil {
		return ""
	}
	for _, d := range cfg.Disks {
		if filepath.Dir(d.Path) != guestKmodDir() {
			continue
		}
		if _, err := os.Stat(d.Path); err != nil {
			return d.Path
		}
	}
	return ""
}
