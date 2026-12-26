package main

// Snapshot / restore / clone — the memory-image side of the sandbox lifecycle.
//
//   snapshotVM           per-sandbox memory snapshot (POST /sandboxes/:id/snapshot)
//   restoreVM            re-spawn CH from a snapshot for the SAME sandbox id
//                        (POST /sandboxes/:id/restore) or for a CLONE id when
//                        clone=true is set
//   snapshotTemplate     warm-pool template builder — snapshots the source VM,
//                        copies the rootfs into the template dir (reflink),
//                        kills the source. Used by warm pool's buildSnapshotTemplate.
//   restoreClone         hot path: per-host warm-pool refill spawns a clone from
//                        a pre-built template snapshot (vs. cold-booting kortix
//                        end-to-end every refill)
//   patchSnapshotConfig  rewrites tap/mac/disk/vsock socket in a CH config.json
//                        so the cloned snapshot points at THIS sandbox's net + disk
//   prepGuestForSnapshot in-VM sync + drop_caches + zero-touch free RAM so the
//                        snapshot's unique bytes are minimal (KSM-merges aggressively);
//                        a template snapshot with keepPageCache only syncs (prepTemplateGuest)
//   guestSendRaw         length-prefixed JSON RPC to invm-agent via vsock
//
// All snapshot ops share the snapTemplateLock mutex per (sandbox or template)
// id — two concurrent ch-remote pause calls on the same VM collide with
// `InvalidStateTransition(Paused, Paused)`.

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func snapshotVM(sandboxID, snapshotID string, scrubEnv []string, clearTmp, clearSSHKeys, durable bool) (any, error) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	if v.gpus > 0 { // the control plane refuses this first
		return nil, fmt.Errorf("gpu_unsupported: a sandbox with a GPU cannot be snapshotted")
	}

	snapDir := filepath.Join(dataRoot, "snapshots", sandboxID, snapshotID)
	if err := os.MkdirAll(snapDir, 0755); err != nil {
		return nil, err
	}
	// Under PT_CH_UID_PER_VM only its owner reaches a snapshot (a disk image of
	// this sandbox); other VMs' uids could otherwise read it by path.
	chPerVMLockNewSnapshotDir(snapDir)
	// The live CH writes the snapshot here (outside the jail), so the dir goes to
	// the uid that CH runs as, not the one configured now (chOwnerForRunningCH).
	chownForRunningCH(v.apiSock, snapDir)

	start := time.Now()
	// 0. Optional pre-pause secret scrub. Runs in the guest before we pause so
	//    the scrubbed state lands in the memory image too — leaving secrets in
	//    cleared dentries would still surface in the dumped /etc/environment
	//    inode if we did this after pause.
	if clearSSHKeys || len(scrubEnv) > 0 {
		capsCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		caps, cerr := (volGuest{}).nativeCaps(capsCtx, sandboxID)
		cancel()
		if err := scrubSupportErr(caps, cerr); err != nil {
			log.Printf("[snapshot] %s: %v", sandboxID, err)
			return nil, err
		}
	}
	if clearTmp || clearSSHKeys || len(scrubEnv) > 0 {
		body := map[string]any{"op": "prep_snapshot"}
		if clearTmp {
			body["clear_tmp"] = true
		}
		if clearSSHKeys {
			body["clear_ssh_keys"] = true
		}
		if len(scrubEnv) > 0 {
			body["scrub_env"] = scrubEnv
		}
		// FAIL CLOSED. This was `_ = guestSendRaw(...)`.
		//
		// The caller did not ask for a best-effort scrub — it named clear_tmp,
		// clear_ssh_keys or scrub_env explicitly. If the guest never got the
		// message, the snapshot that follows CONTAINS THOSE SECRETS and is
		// indistinguishable from one that was scrubbed. Templates are the worst
		// case: a snapshot becomes a base image, so a missed scrub is copied
		// into every sandbox forked from it, forever.
		//
		// A silently-unscrubbed snapshot is worse than no snapshot, so unlike
		// the backup's flush (see main.go, sandbox.backup) this refuses rather
		// than records. The caller can retry; a leaked key cannot be un-leaked.
		if serr := guestSendRaw(sandboxID, body, 5*time.Second); serr != nil {
			log.Printf("[snapshot] %s: secret scrub FAILED (%v) — REFUSING to snapshot; the image would "+
				"still contain the material the caller asked to remove", sandboxID, serr)
			return nil, fmt.Errorf("snapshot %s: guest secret scrub failed, refusing to capture an "+
				"unscrubbed image: %w", sandboxID, serr)
		}
	}
	// Flush guest page cache to the virtual disk so the rootfs copy below is
	// a complete point-in-time image (unsynced writes would otherwise exist
	// only in guest RAM).
	//
	// ...AND SAY SO WHEN IT FAILS. This was `_, _ = guestExec(...)`, the same
	// discarded consistency point as the 2026-08-15 backup bug, in the snapshot
	// path. An unsynced snapshot is not crash-consistent: dirty pages that live
	// only in guest RAM are simply absent from the rootfs copy.
	//
	// Non-fatal, matching the backup: a snapshot without a sync still beats no
	// snapshot. What is not acceptable is that it look identical to a clean one.
	if _, serr := guestExec(sandboxID, []string{"sh", "-c", "sync"}, 10*time.Second); serr != nil {
		log.Printf("[snapshot] %s: guest sync FAILED (%v) — capturing anyway, but this image is NOT "+
			"crash-consistent: writes still in guest RAM are absent from the rootfs copy", sandboxID, serr)
	}

	// DISK-ONLY snapshot — for EVERY sandbox, not just forks. Two CH v52
	// device bugs force this (both verified live 2026-06-10):
	//   1. snapshotting a UFFD-ondemand-restored VM (warm fork) writes a
	//      memory image that aliases LIVE pages — restores served content
	//      written AFTER the snapshot;
	//   2. `ch-remote snapshot` on ANY running VM leaves the guest's
	//      virtio-blk flush wedged afterwards — in-guest `sync` hangs
	//      forever, so the snapshotted-and-resumed VM silently loses its
	//      ability to persist writes.
	// pause → reflink the rootfs → resume has NEITHER problem (the fork
	// disk-only path proved the guest stays fully healthy), is faster
	// (no multi-GB memory write), and gives the product the semantic users
	// expect: a point-in-time DISK image. Memory imaging remains only where
	// the VM is killed immediately after (cold-VM stop-snaps, template
	// warm-capture) — the wedge can't hurt a VM that no longer runs.
	//
	// 1. Pause (crash-consistency window for the reflink; the pre-pause
	//    guest sync above already flushed page cache).
	if err := verifySocketInJail(v.jailDir, "api.sock"); err != nil {
		return nil, fmt.Errorf("snapshot api socket check: %w", err)
	}
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "pause").CombinedOutput(); err != nil {
		return nil, fmt.Errorf("pause: %w: %s", err, out)
	}
	// 2. Disk: reflink — instant CoW on XFS. (The old memory-only snapshot
	// rebuilt restore disks from the TEMPLATE's pristine rootfs, silently
	// losing every file the user wrote.)
	// FOREGROUND on the host's reflink bound, and it is the strongest claim to a
	// slot on the box: the guest is PAUSED for exactly this cp, so every
	// millisecond queued here is a customer VM answering nothing. Ungated
	// entirely before 2026-08-14 — a /fork's snapshot froze a live VM for as long
	// as an unbounded number of concurrent reflinks made it take.
	if err := verifyRegularInJail(v.jailDir, "rootfs.ext4"); err != nil {
		exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").Run()
		go guestSyncClock(sandboxID)
		return nil, fmt.Errorf("snapshot rootfs check: %w", err)
	}
	if out, _, _, err := runReflink("snapshot "+sandboxID, false, "cp", "--reflink=auto",
		filepath.Join(v.jailDir, "rootfs.ext4"), filepath.Join(snapDir, "rootfs.ext4")); err != nil {
		exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").Run() // best-effort resume
		go guestSyncClock(sandboxID)
		return nil, fmt.Errorf("snapshot rootfs copy: %w: %s", err, out)
	}
	// 3. Resume. CH restores the guest's KVM clock on resume, so the guest
	// comes back behind by however long the pause held, which is the reflink:
	// seconds normally, minutes on a fragmented rootfs. Off the response path.
	if out, err := exec.Command("ch-remote", "--api-socket", v.apiSock, "resume").CombinedOutput(); err != nil {
		return nil, fmt.Errorf("resume after snapshot: %w: %s", err, out)
	}
	go guestSyncClock(sandboxID)
	// Restore needs cpu/ram for the cold boot (no config.json to read them
	// from) — persist alongside.
	snapMeta := map[string]any{"diskOnly": true, "cpu": v.cpu, "ramMb": v.ramMb}
	if durable {
		snapMeta["durable"] = true // outlives the sandbox (snapshot_durable.go)
	}
	snapMetaB, _ := json.Marshal(snapMeta)
	if err := os.WriteFile(filepath.Join(snapDir, "snap-meta.json"), snapMetaB, 0644); err != nil {
		return nil, fmt.Errorf("write snap-meta: %w", err)
	}
	// Compute snapshot size + a sha256 over its bytes (config.json || state.json
	// || memory-ranges, in lexical order so the hash is reproducible). The CP
	// signs (sandbox_id, snapshot_id, manifest_hash, size, ts) with Ed25519 so
	// /restore can reject a tampered or DB-forged snapshot before booting it.
	// allocated is what the snapshot holds on disk (stat blocks), next to the
	// logical size: the rootfs is sparse, so the logical size overstates it by
	// tens of GB. Billing prices snapshot storage on this figure. It counts
	// reflink-shared extents in full; the filesystem does not say which are
	// shared.
	var size, allocated int64
	hasher := sha256.New()
	var paths []string
	filepath.Walk(snapDir, func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() {
			size += info.Size()
			if st, ok := info.Sys().(*syscall.Stat_t); ok {
				allocated += int64(st.Blocks) * 512
			}
			// The rootfs is EXCLUDED from the manifest hash: it's tens of GB
			// logical (sparse) and hashing it pushed snapshots from ~4s to
			// 2m+ (measured). The signature keeps its original scope —
			// memory/state/config — same trust model as before the disk was
			// captured at all (and as the unsigned stop-snap path).
			if filepath.Base(p) != "rootfs.ext4" {
				paths = append(paths, p)
			}
		}
		return nil
	})
	sort.Strings(paths)
	for _, p := range paths {
		f, err := os.Open(p)
		if err != nil {
			return nil, fmt.Errorf("manifest hash open %s: %w", p, err)
		}
		// Domain-separate per-file: write the basename + 0-byte before the bytes
		// so two files with identical content but different names hash differently.
		hasher.Write([]byte(filepath.Base(p)))
		hasher.Write([]byte{0})
		if _, err := io.Copy(hasher, f); err != nil {
			f.Close()
			return nil, fmt.Errorf("manifest hash read %s: %w", p, err)
		}
		f.Close()
	}
	manifestHash := hex.EncodeToString(hasher.Sum(nil))
	took := time.Since(start)
	log.Printf("[host-agent] sandbox %s snapshot %s done in %s (size=%d allocated=%d hash=%s)", sandboxID, snapshotID, took, size, allocated, manifestHash[:16])
	return map[string]any{"path": snapDir, "sizeBytes": size, "allocatedBytes": allocated, "tookMs": took.Milliseconds(), "manifestHash": manifestHash}, nil
}

// restoreVM stops any current VM for sandboxID, then starts a fresh CH from the snapshot.
// If clone=true, snapshot belongs to sourceSandboxID — we read from there but write into our own jail.
//
// CH 51 quirks (verified in vivo):
//   - --kernel REQUIRED even with --restore
//   - VM comes up Running (not Paused) — DO NOT call resume
//   - --net/--vsock overrides ADD a NEW device on top of the restored one (causing 2 vsocks)
//   - Best path: pass ONLY --kernel --restore --seccomp; let snapshot's config restore.
//   - Pre-conditions before restore:
//     1) The snapshot's disk path must exist (we re-create it under the same path)
//     2) The TAP from the snapshot's net config must exist (we re-create with same name+MAC)
//   - For SAME-sandbox restore, the snapshot's paths are exactly what we'd use anyway.
//   - For clone (different sandbox id), this approach won't work — needs separate handling.
//   - egress is the policy the control plane replayed into this command (the
//     CLONE's own on the clone path), nil when it sent none. A parameter, not a
//     lookup: see the note above applyEgressPolicyToTap.
//   - diskRamMb is the RAM a disk-only snapshot boots with when the command
//     names one (sandbox.clone ramMb), 0 for the snapshot's own (snap-meta.json).
//     A copy of a burst RAM sandbox (cpu_burst.go; the control plane's
//     sandboxBurstRamMb) is named the RAM its source asked for: the snapshot
//     recorded the guest's burst RAM, and a cold boot's kernel initialises all of
//     it. A memory image's RAM is fixed in it, so it restores as it was.
func restoreVM(sandboxID, snapshotID string, vsockCid uint32, clone bool, sourceSandboxID, kernelPath, rootfsPath string, diskRamMb int, egress *egresspolicy.Wire) (string, error) {
	stopVM(sandboxID) // safe even if not running

	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	if err := os.MkdirAll(jailDir, chPerVMPrivateDirPerm()); err != nil {
		return "", err
	}
	apiSock := filepath.Join(jailDir, "api.sock")
	// Stale unix sockets from a previously-killed CH would make the new CH
	// fail with EADDRINUSE before it even gets to load the snapshot. Caught
	// us in wave 7's host-loss recovery test — kill -9 on CH leaves
	// api.sock + vsock.sock on disk; the next bind has to start from a
	// clean slate.
	_ = os.Remove(apiSock)
	_ = os.Remove(filepath.Join(jailDir, "vsock.sock"))

	srcSandbox := sandboxID
	if clone {
		srcSandbox = sourceSandboxID
	}
	snapDir := filepath.Join(dataRoot, "snapshots", srcSandbox, snapshotID)
	// CH (PT_CH_UID user) reads the memory image + state from here — directly on a
	// restore-in-place, through the jail/snap symlinks on a clone — so it must be
	// readable by that user. The source lives outside the jail. No-op when unset.
	// Under PT_CH_UID_PER_VM it is never chowned: several VMs may restore from it
	// at once, so the launch gives this VM's uid its own ACL entries instead
	// (chPerVMPrepareLaunch → grantSourceLocked).
	chownTreeForCH(snapDir)

	// Snapshot-time DISK: snapshots taken since 2026-06-10 carry the rootfs
	// (snapshotVM reflinks it under pause). Restoring/cloning from THAT is
	// what makes restore a true point-in-time — the old behavior rebuilt the
	// disk from the TEMPLATE's pristine rootfs, silently dropping every file
	// the user wrote since create. Legacy snapshots without it keep the old
	// (template) source.
	if snapRootfs := filepath.Join(snapDir, "rootfs.ext4"); func() bool { _, e := os.Stat(snapRootfs); return e == nil }() {
		rootfsPath = snapRootfs
	}
	// Disk-only snapshot (fork-origin source — its memory image would be
	// garbage, see snapshotVM): cold-boot the snapshot's disk instead of a
	// CH memory restore. Works identically for restore-in-place and clone.
	var snapMeta struct {
		DiskOnly bool `json:"diskOnly"`
		Cpu      int  `json:"cpu"`
		RamMb    int  `json:"ramMb"`
	}
	if mb, merr := os.ReadFile(filepath.Join(snapDir, "snap-meta.json")); merr == nil {
		_ = json.Unmarshal(mb, &snapMeta)
	}
	if snapMeta.DiskOnly {
		ramMb := snapMeta.RamMb
		if diskRamMb > 0 {
			ramMb = diskRamMb
		}
		ip, err := restoreVMLaunch.bootDisk(sandboxID, snapMeta.Cpu, ramMb, 0, 0, kernelPath, rootfsPath, vsockCid, egress)
		if err != nil {
			return "", fmt.Errorf("disk-only snapshot boot: %w", err)
		}
		log.Printf("[host-agent] sandbox %s restored DISK-ONLY from %s/%s (cold boot of snapshot disk, clone=%v ip=%s ram=%dMiB snapshot_ram=%dMiB)",
			sandboxID, srcSandbox, snapshotID, clone, ip, ramMb, snapMeta.RamMb)
		return ip, nil
	}
	// A memory image brings back only the devices its own config names, so
	// volume devices prepared for this boot would never reach the guest.
	// Reported, the mounts park and the next start opens them; dropped
	// silently they would sit pending on a running sandbox.
	volAbortBootReport(sandboxID, "restored from a memory image, which carries no volume devices; stop and start the sandbox to remount")

	// Read the snapshot's config so we can re-create matching pre-conditions
	cfgBytes, err := os.ReadFile(filepath.Join(snapDir, "config.json"))
	if err != nil {
		return "", fmt.Errorf("read snapshot config: %w", err)
	}
	var cfg struct {
		Disks []struct {
			Path string `json:"path"`
			ID   string `json:"id"`
		} `json:"disks"`
		Net  []struct{ Tap, Mac string } `json:"net"`
		Cpus struct {
			BootVcpus int `json:"boot_vcpus"`
		} `json:"cpus"`
		Memory struct {
			Size int64 `json:"size"`
		} `json:"memory"`
	}
	_ = json.Unmarshal(cfgBytes, &cfg)
	// Cpu + RAM extracted from the snapshot config drive per-VM cgroup caps
	// when we launch CH. CH config.json's memory.size is BYTES.
	snapCpu := cfg.Cpus.BootVcpus
	snapRamMb := int(cfg.Memory.Size / 1024 / 1024)

	// Fork/clone path needs a UNIQUE TAP/MAC/IP per clone — otherwise parallel
	// forks of the same parent collide on the host bridge and only the first
	// clone's vsock.sock works. The warm-pool restoreClone() path does this
	// right; this branch lifts the same logic so the public /fork API works
	// for arbitrary parallelism.
	var tapName, mac, ip string
	var ipOct int
	var oldMac string
	if clone {
		// A volume disk in the snapshot is the SOURCE's live device, and the
		// guest memory being cloned caches its filesystem at the snapshot
		// moment; no device can stand in for it. Refuse rather than let two
		// guests write one volume device.
		for _, d := range cfg.Disks {
			if strings.HasPrefix(d.ID, "vol-") {
				return "", fmt.Errorf("snapshot %s has volume disk %s attached; a sandbox with mounted volumes cannot be cloned from memory", snapshotID, d.ID)
			}
		}
		if len(cfg.Net) > 0 {
			oldMac = cfg.Net[0].Mac
		}
		var newIP, newMac string
		ipOct, newIP, newMac, err = allocIP()
		if err != nil {
			return "", fmt.Errorf("clone allocIP: %w", err)
		}
		tapName = fmt.Sprintf("pt-fork-%d", ipOct)
		mac = newMac
		ip = newIP
		if err := setupTAP(tapName, mac, ip); err != nil {
			releaseIP(ipOct)
			return "", fmt.Errorf("clone setupTAP: %w", err)
		}
		meterBindTap(sandboxID, tapName, ip)
		rcRelayEnsure(sandboxID, ip)
		// The fork comes up holding the SNAPSHOT's baked address and only moves
		// to its own after the reconfigure_net below, so bind the baked pair too
		// or every frame it sends in that window is dropped as spoofed. The
		// reconcile pass drops the baked entry once truth says otherwise.
		if bakedIP, _, ok := l2iso.MACToIP(oldMac); ok {
			addTapBindings(tapName, l2iso.Binding{IP: bakedIP, MAC: oldMac})
		}
		// 1) reflink the parent rootfs (CoW — instant on XFS reflink=1)
		cloneRootfs := filepath.Join(jailDir, "rootfs.ext4")
		if out, _, _, err := runReflink("restore-clone "+sandboxID, false, "cp", "--reflink=auto", rootfsPath, cloneRootfs); err != nil {
			teardownTAP(tapName)
			releaseIP(ipOct)
			return "", fmt.Errorf("clone rootfs: %w: %s", err, out)
		}
		// 2) build a clone-specific snap dir with patched config.json. memory-ranges
		//    and state.json are symlinked to the parent so KSM gets to dedupe across
		//    every clone of the same parent — same trick the warm pool uses.
		cloneSnapDir := filepath.Join(jailDir, "snap")
		if err := os.MkdirAll(cloneSnapDir, 0755); err != nil {
			teardownTAP(tapName)
			releaseIP(ipOct)
			return "", err
		}
		patched, err := patchSnapshotConfig(cfgBytes, oldMac, mac, tapName, cloneRootfs, filepath.Join(jailDir, "vsock.sock"), vmRateLimitsFor(sandboxID))
		if err != nil {
			teardownTAP(tapName)
			releaseIP(ipOct)
			return "", fmt.Errorf("patch config: %w", err)
		}
		if err := os.WriteFile(filepath.Join(cloneSnapDir, "config.json"), patched, 0644); err != nil {
			teardownTAP(tapName)
			releaseIP(ipOct)
			return "", err
		}
		for _, f := range []string{"state.json", "memory-ranges"} {
			_ = os.Remove(filepath.Join(cloneSnapDir, f))
			if err := os.Symlink(filepath.Join(snapDir, f), filepath.Join(cloneSnapDir, f)); err != nil {
				teardownTAP(tapName)
				releaseIP(ipOct)
				return "", fmt.Errorf("symlink %s: %w", f, err)
			}
		}
		// Redirect CH at our patched dir, not the parent's.
		snapDir = cloneSnapDir
	} else {
		// Non-clone restore: re-create the disk + TAP exactly as the snapshot
		// had them. AND patch the config (same way clones do) so CH actually
		// honors the snapshot's vsock/net/disk devices instead of ignoring
		// them when --kernel is passed. The previous "non-clone keeps
		// --kernel" path made CH come up with the default 512 MB config and
		// no vsock device, so the in-VM agent was never reachable post-
		// restore — every /v1/sandboxes/:id/restore failed with "in-VM agent
		// didn't respond within 1m30s" until the sandbox flipped to
		// failed-start. Now: write a patched config.json into a per-sandbox
		// snap dir, point CH at that, drop --kernel + --net.
		if len(cfg.Disks) > 0 {
			dst := cfg.Disks[0].Path
			if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
				return "", err
			}
			if out, _, _, err := runReflink("restore "+sandboxID, false, "cp", "--reflink=auto", rootfsPath, dst); err != nil {
				return "", fmt.Errorf("clone rootfs to %s: %w: %s", dst, err, out)
			}
		}
		if len(cfg.Net) > 0 {
			tapName, mac = cfg.Net[0].Tap, cfg.Net[0].Mac
			// Derive the IP from the MAC BEFORE the TAP exists: setupTAP binds
			// the pair into the anti-spoof sets, so it needs the address. A MAC
			// that does not decode (not one allocIP minted) leaves ip empty; the
			// TAP is then created unbound and the coverage check in
			// reconcileL2Sets keeps anti-spoof disarmed rather than blackholing
			// it.
			var decoded bool
			ip, ipOct, decoded = l2iso.MACToIP(mac)
			if !decoded {
				log.Printf("[host-agent] WARN restore %s: MAC %q does not decode to a pool IP; TAP left unbound", sandboxID, mac)
			}
			teardownTAP(tapName)
			if err := setupTAP(tapName, mac, ip); err != nil {
				return "", fmt.Errorf("setupTAP %s: %w", tapName, err)
			}
			meterBindTap(sandboxID, tapName, ip) // no-op when ip did not decode
			rcRelayEnsure(sandboxID, ip)
			if decoded {
				ipMu.Lock()
				collided := usedIPs[ipOct]
				usedIPs[ipOct] = true
				ipMu.Unlock()
				if collided {
					teardownTAP(tapName)
					return "", fmt.Errorf("ip collision: %s already in use on this host (bridge would conflict)", ip)
				}
			}
		}
		// Release the TAP + IP reserved just above on any error return below. The
		// clone branch inlines this same teardown after every error; the non-clone
		// branch used to leak both (TAP eventually swept after 60s, but the IP slot
		// stayed in usedIPs until a host-agent restart). Guarded: tapName is empty
		// when the snapshot had no net device, so cleanup is a no-op there.
		cleanupNet := func() {
			if tapName != "" {
				teardownTAP(tapName)
				releaseIP(ipOct)
			}
		}
		// Build a patched per-sandbox snap dir mirroring the clone-path layout.
		patchSnapDir := filepath.Join(jailDir, "snap")
		if err := os.MkdirAll(patchSnapDir, 0755); err != nil {
			cleanupNet()
			return "", err
		}
		var diskDst string
		if len(cfg.Disks) > 0 {
			diskDst = cfg.Disks[0].Path
		}
		patched, err := patchSnapshotConfig(cfgBytes, mac, mac, tapName, diskDst, filepath.Join(jailDir, "vsock.sock"), vmRateLimitsFor(sandboxID))
		if err != nil {
			cleanupNet()
			return "", fmt.Errorf("patch restore config: %w", err)
		}
		if err := os.WriteFile(filepath.Join(patchSnapDir, "config.json"), patched, 0644); err != nil {
			cleanupNet()
			return "", err
		}
		for _, f := range []string{"state.json", "memory-ranges"} {
			_ = os.Remove(filepath.Join(patchSnapDir, f))
			if err := os.Symlink(filepath.Join(snapDir, f), filepath.Join(patchSnapDir, f)); err != nil {
				cleanupNet()
				return "", fmt.Errorf("symlink %s: %w", f, err)
			}
		}
		snapDir = patchSnapDir
	}

	// Network policy for the restored / cloned guest, applied to the fresh TAP
	// BEFORE cloud-hypervisor is launched.
	//
	// restoreVM ALWAYS hands the guest a new TAP — teardownTAP + setupTAP on
	// the restore path, a freshly allocated one on the clone path — and
	// teardownTAP takes the per-sandbox nft chain with it. Without this replay a
	// locked-down sandbox comes back from /restore, and a clone or fork of one
	// is born, with fully open egress while the control plane still reports the
	// policy. Both branches converge here, so there is one apply point rather
	// than one per branch.
	//
	// Fail the restore, don't downgrade to open: a caller who asked for a locked
	// sandbox and got an open one is strictly worse off than one who got an
	// error. Same rule as the cold-boot path in startVM.
	//
	// RESIDUAL WINDOW, clone path only: the chain is hooked in by `ip saddr
	// <newIP>`, and a clone comes up holding the SNAPSHOT's baked address until
	// the reconfigure_net below lands (tens of ms, serialized per source). While
	// it still sources from the baked IP its packets miss this chain. The
	// cross-tenant drops (table bridge pt_l2_v1, chain pt_xtenant at forward
	// priority -20) are unaffected, so the exposure is "can reach the internet
	// for that window", not "can reach a neighbour". Closing it properly means
	// bringing the clone up on a DETACHED tap the way restoreClone does, which
	// is a change to the clone boot sequence (verifyGuestOnIP provokes ARP over
	// the bridge) and wants a host with KVM to prove out.
	if egress != nil {
		cleanupTap := func() {
			if tapName != "" {
				teardownTAP(tapName)
				releaseIP(ipOct)
			}
		}
		if tapName == "" {
			// The snapshot carries no net device, so the guest comes up with no
			// interface at all and there is no egress to filter. Log it: a policy
			// arriving for a NIC-less guest means the control plane and this
			// snapshot disagree about the sandbox's shape.
			log.Printf("[host-agent] WARN restore %s: egress policy supplied but the snapshot has no net device; nothing to apply", sandboxID)
		} else if ip == "" {
			// The per-sandbox chain is hooked in by `ip saddr <vmIP>`; with no
			// address there is nothing to match on and the policy would be
			// installed but never consulted. Refuse rather than pretend.
			cleanupTap()
			return "", fmt.Errorf("cannot apply network policy: MAC %q does not decode to a pool IP", mac)
		} else if err := applyEgressPolicyToTap(sandboxID, tapName, ip, *egress); err != nil {
			cleanupTap()
			return "", fmt.Errorf("apply network policy: %w", err)
		}
	}

	// CH 51's --restore loads kernel/memory/disks/net/vsock from the snapshot's
	// config.json. Both clone AND non-clone paths now use a patched config
	// (vsock socket + serial backend + tap/mac), so DON'T pass --kernel /
	// --net here — those flags make CH silently fall back to its built-in
	// defaults and ignore the saved devices (vsock vanishes; in-VM agent
	// becomes unreachable; sandbox flips to failed-start after 1m30s).
	args := []string{
		"--api-socket", apiSock,
		"--restore", fmt.Sprintf("source_url=file://%s", snapDir),
		"--seccomp", "true",
	}
	_ = vsockCid
	clearVMCPUMax(sandboxID) // a snapshot restore runs at its own vCPUs (cpu_burst.go)
	cmd, err := restoreVMLaunch.startCH(sandboxID, snapCpu, snapRamMb, args, openLogShared(jailDir, "ch.log"))
	if err != nil {
		if tapName != "" {
			teardownTAP(tapName)
			releaseIP(ipOct)
		}
		return "", fmt.Errorf("ch restore start: %w", err)
	}

	epoch := bootEpochCounter.Add(1)
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{
		cmd: cmd, jailDir: jailDir, apiSock: apiSock,
		vsockCid: vsockCid, tapName: tapName, ip: ip, mac: mac,
		cpu: snapCpu, ramMb: snapRamMb, epoch: epoch,
	}
	vmsMu.Unlock()
	wakePeerReconcileIfMember(sandboxID)
	go watchCHExit(sandboxID, cmd, epoch)

	// Wait until CH's API ANSWERS, not until its socket file exists. The file
	// appears before CH accepts on it, and CH answers nothing until --restore
	// finishes, which under a burst of restores on one host runs past the 400 ms
	// this loop used to allow. The resume below then failed ("Error opening HTTP
	// socket: Connection refused"), was logged as a warning, and the guest stayed
	// PAUSED: the wait for its agent ran the full 20 s and the control plane
	// cold-booted the create instead (Dev h3 2026-12-04 22:27:48: a 20-create
	// burst, one restore 31.6 s; the only resume warn and the only
	// "guest unreachable post-restore" on the host in two hours).
	// waitCHAPIReady is the wait loadAndResume already uses for the same reason.
	if err := restoreVMLaunch.waitCHAPIReady(sandboxID, apiSock, filepath.Join(jailDir, "ch.log"), cmd.Process.Pid); err != nil {
		restoreVMFailTeardown(sandboxID, clone)
		return "", fmt.Errorf("restore: %w", err)
	}

	// ─── critical section for clones ───
	// Per restoreClone()'s design: the brief window where the guest is alive
	// at the source's IP MUST be serialized across all clones of the same
	// source — otherwise N clones come up at the same IP simultaneously and
	// the bridge can't disambiguate. Acquire the per-source mutex BEFORE
	// resume so only one clone is running-at-old-ip at a time.
	if clone {
		mu, release := snapTemplateLock("fork:" + srcSandbox)
		mu.Lock()
		defer release() // unlock + reap the per-source map entry
	}

	// CH 51 restore comes up Paused. Resume explicitly. A resume that fails
	// leaves the guest paused, so fail now: waiting on its agent only delays
	// the caller's fallback.
	if out, err := chRemoteCtx(apiSock, 30*time.Second, "resume"); err != nil && !resumeAlreadyRunning(out) {
		restoreVMFailTeardown(sandboxID, clone)
		return "", fmt.Errorf("resume after restore: %w: %s", err, strings.TrimSpace(string(out)))
	}
	openVsockSock(filepath.Join(jailDir, "vsock.sock"))

	if clone {
		// Ask invm-agent to flip its eth0 to the new IP. Retry while the
		// in-VM agent comes back from the snapshot image (vsock listener
		// races CH's vsock device probe). doReconfigureNet replies BEFORE
		// applying so the connection survives the addr flush.
		var rcfgErr error
		for i := 0; i < 50; i++ {
			rcfgErr = guestSendRaw(sandboxID, withGuestIP6(map[string]any{
				"op": "reconfigure_net", "ip": ip, "mask": 16, "gateway": "10.42.0.1",
			}, ip, egressRefusesIP6(egress)), 1*time.Second)
			if rcfgErr == nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if rcfgErr != nil {
			log.Printf("[host-agent] clone %s reconfigure_net never landed: %v", sandboxID, rcfgErr)
		}
		// Verify the guest actually owns the new IP on the bridge — a fire-and-
		// forget reconfigure_net can silently leave it on the baked IP, which
		// breaks ALL ingress (edge/proxy route to the row IP). See verifyGuestOnIP.
		if verr := verifyGuestOnIP(sandboxID, ip, mac, egressRefusesIP6(egress), 8*time.Second); verr != nil {
			stopVM(sandboxID)
			return "", fmt.Errorf("clone IP verify: %w", verr)
		}
		waitGuestNetSettled(sandboxID)
		// Fix the frozen guest clock + start the net keepalive (the real fix for
		// the missed-RX-interrupt stall) — see guestSyncClock / startGuestNetKeepalive.
		guestSyncClock(sandboxID)
		go startGuestNetKeepalive(sandboxID)
		go migrateGuestTmp(sandboxID)
		go applyGuestBaseline(sandboxID)
	}
	log.Printf("[host-agent] sandbox %s restored from %s/%s (pid=%d ip=%s tap=%s mac=%s clone=%t)", sandboxID, srcSandbox, snapshotID, cmd.Process.Pid, ip, tapName, mac, clone)
	return ip, nil
}

// restoreVMLaunch is how restoreVM starts the hypervisor and waits for its API:
// a var so tests can drive its failure branches without a hypervisor.
var restoreVMLaunch = struct {
	startCH        func(sandboxID string, cpu, ramMb int, args []string, chLog *os.File) (*exec.Cmd, error)
	waitCHAPIReady func(sandboxID, apiSock, chLogPath string, chPid int) error
	// bootDisk cold-boots a disk-only snapshot's disk (startVM).
	bootDisk func(sandboxID string, cpu, ramMb, gpus, diskGb int, kernelPath, rootfsPath string, vsockCid uint32, egress *egresspolicy.Wire) (string, error)
}{startCH, waitCHAPIReady, startVM}

// restoreVMFailTeardown stops a restore that failed with its hypervisor
// launched. An in-place restore (sandbox.restore) runs in the jail of a STOPPED
// sandbox: its rootfs and stop-snap are the user's, so the disk is kept, as
// every other failure branch of that handler keeps it (main.go sandbox.restore:
// stopVM there would turn a transient failure into data loss). A clone's jail
// is the new sandbox's own and goes, as on the clone handler's other failures.
func restoreVMFailTeardown(sandboxID string, clone bool) {
	if clone {
		stopVM(sandboxID)
		return
	}
	stopVMKeepDisk(sandboxID)
}

// ─────────────── snapshot template + restore-clone ───────────────
//
// Strategy (matches CubeSandbox's `fast_restore` pattern):
//
//   - Snapshot template = a paused-then-snapshotted reference VM stored under
//     /var/platinum/data/snapshot-templates/<name>/{config.json,state.json,memory-ranges,
//     rootfs-template.ext4, meta.json}.
//   - Each restore creates a per-clone dir with a reflinked rootfs and a patched
//     config.json (new TAP, new MAC, clone-specific rootfs path). The shared
//     `memory-ranges` and `state.json` are symlinked, so CH's restore opens the
//     memory file with MAP_PRIVATE and every clone CoW-shares physical pages
//     via the host page cache. Plus host-wide KSM dedupes pages further.
//   - The guest still believes its IP is the snapshot's IP. The host calls
//     reconfigure_net via invm-agent immediately after resume to swap to a unique
//     per-clone IP. A per-template mutex serializes this brief window so only
//     one clone is at the snapshot-time IP at a time.

// Refcounted per-key mutex map. The previous version leaked entries forever:
// every "snap:<sandboxID>" + "fork:<sandboxID>" key created a permanent map
// entry on first use and was never cleaned up. Long-lived host-agent →
// slow-leak the map.
//
// Pattern:
//
//	mu, release := snapTemplateLock(name)
//	mu.Lock(); defer release()
//
// release() unlocks AND decrements refcount; when refcount reaches 0 the
// entry is deleted from the map. Per-template names (warm-base-256 etc.)
// stay live across refcount=0 because the warm-pool maintainer reuses them
// every cycle — but per-sandbox names (`snap:sbx_xxx`, `fork:sbx_xxx`) get
// reaped after their critical section completes. Old call sites that used
// `defer mu.Unlock()` keep working — it's a no-op double-unlock; the
// release() is what actually cleans up.
type lockEntry struct {
	mu  sync.Mutex
	ref int
}

var snapshotTemplateMu sync.Mutex
var snapshotTemplateLocks = map[string]*lockEntry{}

func snapTemplateLock(name string) (*sync.Mutex, func()) {
	snapshotTemplateMu.Lock()
	e, ok := snapshotTemplateLocks[name]
	if !ok {
		e = &lockEntry{}
		snapshotTemplateLocks[name] = e
	}
	e.ref++
	snapshotTemplateMu.Unlock()
	return &e.mu, func() {
		e.mu.Unlock()
		snapshotTemplateMu.Lock()
		e.ref--
		if e.ref <= 0 {
			delete(snapshotTemplateLocks, name)
		}
		snapshotTemplateMu.Unlock()
	}
}

type snapshotMeta struct {
	Name     string `json:"name"`     // template name
	GuestIP  string `json:"guestIp"`  // IP the guest believes it has
	GuestMac string `json:"guestMac"` // MAC the guest believes it has
	RamMb    int    `json:"ramMb"`
	Cpu      int    `json:"cpu"`
	BuiltAt  string `json:"builtAt"`
	// FsFrozen: the guest's root filesystem was frozen across the capture, so
	// every clone restores frozen and restoreCloneFrom thaws it (thawFS).
	FsFrozen bool `json:"fsFrozen,omitempty"`
	// GuestSRSO: "microcode" when the captured guest booted with
	// spec_rstack_overflow=microcode (guest_srso.go); every restore inherits it.
	GuestSRSO string `json:"guestSrso,omitempty"`
}

// templateCaptureQuiesce freezes a template builder's root filesystem for its
// capture and reports whether the capture is taken frozen (its clones then
// thaw, restoreCloneOpts). A guest that refuses the freeze is captured
// unfrozen, as every capture was before this freeze existed, rather than
// failing the capture: a template that cannot be built is worse than one taken
// the old way. The refused freeze is thawed best-effort first, so a freeze that
// landed after its RPC gave up (or one another caller left behind) does not
// ride into a capture whose meta says it is not frozen.
func templateCaptureQuiesce(sandboxID, templateName string, freeze func() (stopQuiesce, error), thaw func() error) bool {
	quiesce, qerr := freeze()
	switch quiesce {
	case stopQuiesceFrozen:
		return true
	case stopQuiesceRefused:
		log.Printf("[host-agent] template capture %s (%s): guest fs would not freeze (%v); capturing unfrozen, as before the freeze existed", templateName, sandboxID, qerr)
		if terr := thaw(); terr != nil {
			log.Printf("[host-agent] template capture %s (%s): fs_thaw after the refused freeze failed (%v); the guest's own %dms watchdog thaws it", templateName, sandboxID, terr, stopFreezeHoldMs)
		}
	}
	return false
}

// snapshotTemplate pauses a running pool VM, takes a CH snapshot under
// /var/platinum/data/snapshot-templates/<name>/, and copies the live rootfs into
// the template dir as rootfs-template.ext4 (so reflink-clones can survive after
// the source sandbox is deleted). Source VM is killed afterwards. keepPageCache
// leaves the guest's page cache in the image (prepTemplateGuest); densify
// densifies the capture's rootfs after the snapshot, compact compacts it only
// (densify.go); zeroHoles punches the memory image's all-zero page runs to
// holes (template_zero_holes.go).
func snapshotTemplate(sandboxID, templateName string, keepPageCache, densify, compact, zeroHoles bool) (_ any, err error) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok {
		return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}

	// EVERY exit from here on must actually release the VM, because the caller
	// reports `state: "deleted"` for this sandbox whether we return an error or
	// not (template.snapshot in main.go). Until 2026-09-07 no failure path did.
	//
	// Prod 2026-09-07 10:45:41 is what that costs. A warm-capture reflink was
	// refused at its 60 s deadline, this function returned at the copy below,
	// and the guest was left PAUSED with its IP, TAP, jail and rootfs still
	// held — while the control plane recorded the sandbox as deleted and free to
	// forget. No reaper collects it either: sweepOrphanCH only kills CH
	// processes that are NOT in vms[], and this one still is, precisely because
	// stopVM never ran. It survives until the host-agent restarts.
	//
	// The pause and CH-snapshot failures have the same shape and are worse —
	// there the guest is left RUNNING under a row that says deleted, which is
	// how one address ends up with two VMs on it (reaper.go). One defer covers
	// all of them: the source sandbox is consumed by this operation on failure
	// exactly as it is on success, which is what the caller has always told the
	// control plane.
	defer func() {
		if err != nil {
			stopVM(sandboxID)
		}
	}()
	defer noteLiveResizeOptOut(sandboxID, false)

	// A template snapshot is every clone's config. One taken from a boot with
	// live-resize headroom would hand a virtio-mem device and spare vCPU slots
	// to the whole warm pool, which restores have never been validated with.
	// Builders boot with liveResize:false (seedBaker); this is the fence for a
	// control plane that predates that field on a host that has the flag on.
	if c, cerr := chComputeOf(v.apiSock); cerr == nil && (c.MaxVcpus > c.BootVcpus || c.VirtioMem) {
		return nil, fmt.Errorf("template snapshot refused: the builder booted with live-resize headroom (max %d vCPU, virtio-mem %v); boot it with liveResize:false", c.MaxVcpus, c.VirtioMem)
	}

	// With flags.guest_kvm, the guest's kvm module is loaded before its memory is
	// captured, so every restore of it has /dev/kvm (guest_kvm.go templateCaptureKVM).
	// Before the template dir is cleared: the step waits on the guest, and a host
	// still listing the old capture must not restore from an emptied dir meanwhile.
	templateCaptureKVM(sandboxID, templateName)

	snapDir := filepath.Join(dataRoot, "snapshot-templates", templateName)
	if err := os.RemoveAll(snapDir); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(snapDir, 0755); err != nil {
		return nil, err
	}
	// Under PT_CH_UID_PER_VM only the CH writing it reaches it while it is
	// written; its clones later get per-uid ACL entries.
	chPerVMLockNewSnapshotDir(snapDir)
	// The live CH writes the template snapshot here (outside the jail), so the
	// dir goes to the uid that CH runs as (chOwnerForRunningCH). A per-VM uid gets
	// it through its record: its release hands the capture back to root.
	chownForRunningCH(v.apiSock, snapDir)

	// Pre-snapshot prep inside the guest (prepTemplateGuest): a sync, and unless the
	// caller keeps the page cache, drop_caches and a zero-touch of free RAM. Best-effort.
	prepTemplateGuest(sandboxID, keepPageCache)

	// Quiesce block I/O across pause+snapshot, as a stop does (stop_quiesce.go).
	// CH v52 saves the virtio-blk queue as the guest sees it and drops a request
	// the backend accepted but had not completed. A capture taken with one in
	// flight restores EVERY clone with a dead disk: Dev h3 2026-12-04, a node:22
	// capture taken right after boot, whose clones' first disk request carried an
	// invalid guest address (CH: GetHostAddress(InvalidGuestAddress)) and every
	// file read after it was EIO, while the sandboxes read running and node -v
	// still answered from the captured page cache. The other host's capture of
	// the same template, the same minute, restored fine.
	//
	// ROLLBACK: a capture taken frozen says so in its meta.json (fsFrozen) and
	// only an agent that reads the field thaws its clones. An agent rolled back
	// past it restores every clone of such a capture with its root filesystem
	// frozen: the guest's own fs_freeze watchdog, held in the captured memory,
	// thaws each clone up to stopFreezeHoldMs (60 s) after it resumes, and until
	// then its writes block (the old agent's clone-hygiene identity step, a
	// write, waits out its own ~25 s budget first). Recapture those templates,
	// or roll forward, after such a rollback.
	if err := verifySocketInJail(v.jailDir, "api.sock"); err != nil {
		return nil, fmt.Errorf("template snapshot api socket check: %w", err)
	}
	fsFrozen := templateCaptureQuiesce(sandboxID, templateName,
		func() (stopQuiesce, error) { return freezeGuestForStopSnapshot(sandboxID) },
		func() error { return thawGuestFS(sandboxID) })

	start := time.Now()
	if out, perr := exec.Command("ch-remote", "--api-socket", v.apiSock, "pause").CombinedOutput(); perr != nil {
		return nil, fmt.Errorf("pause: %w: %s", perr, out)
	}
	if out, serr := exec.Command("ch-remote", "--api-socket", v.apiSock, "snapshot", "file://"+snapDir).CombinedOutput(); serr != nil {
		// No resume here any more. Putting the guest back on its feet reads as
		// kindness and is not: the caller reports this sandbox as deleted
		// regardless, so a resumed guest is a VM serving traffic under a row
		// that says it is gone. The defer above stops it instead.
		return nil, fmt.Errorf("snapshot: %w: %s", serr, out)
	}
	snapMs := time.Since(start).Milliseconds()
	// A template never carries direct I/O on its root disk: each restore from
	// it decides (root_disk_direct.go). A failure leaves direct=on in it, which
	// every restore by this agent rewrites anyway.
	if err := bufferRootDiskInSnapshot(filepath.Join(snapDir, "config.json")); err != nil {
		log.Printf("[host-agent] snapshot-template %s: config root disk mode: %v", templateName, err)
	}

	// The memory image's all-zero page runs become holes (template_zero_holes.go),
	// before meta.json makes the image visible and before the warm below reads it.
	if zeroHoles {
		punchTemplateZeroHoles(templateName, snapDir)
	}

	// Copy live rootfs into the template (reflink, ~0ms on XFS).
	srcRootfs := filepath.Join(v.jailDir, "rootfs.ext4")
	tplRootfs := filepath.Join(snapDir, "rootfs-template.ext4")
	// Background: the source VM is killed immediately below, so nobody is waiting
	// on this one.
	if out, _, _, cerr := runReflink("warm-capture "+sandboxID, true, "cp", "--reflink=auto", srcRootfs, tplRootfs); cerr != nil {
		return nil, fmt.Errorf("copy rootfs to template: %w: %s", cerr, out)
	}

	// Before meta.json, which makes the snapshot visible (scanSnapshotTemplates):
	// the heartbeat never reports a kept-cache image without its mark.
	if keepPageCache {
		if werr := markPageCacheKept(snapDir); werr != nil {
			log.Printf("[host-agent] snapshot-template %s: page-cache mark not written (%v); the control plane re-bakes it once", templateName, werr)
		}
	}

	// The guest's SRSO mode, read off the snapshot's own command line, marked
	// before meta.json too (guest_srso.go).
	guestSRSO := ""
	if snapshotBootedSRSO(snapDir) {
		guestSRSO = "microcode"
		if werr := markGuestSRSO(snapDir); werr != nil {
			log.Printf("[host-agent] snapshot-template %s: guest SRSO mark not written (%v); meta.json still says it", templateName, werr)
		}
	}

	// Write meta so future restores know the snapshot's guest IP/MAC.
	meta := snapshotMeta{
		Name: templateName, GuestIP: v.ip, GuestMac: v.mac,
		RamMb: 0, Cpu: 0, // filled if caller passes them via cmd payload
		BuiltAt:  time.Now().UTC().Format(time.RFC3339),
		FsFrozen: fsFrozen,
	}
	meta.GuestSRSO = guestSRSO
	mb, _ := json.Marshal(meta)
	_ = os.WriteFile(filepath.Join(snapDir, "meta.json"), mb, 0644)
	// Before the source's address goes back to the pool: every fork of this
	// capture wakes up holding it (template_ip_claims.go).
	claimTemplateIP(v.ip)

	// Source no longer needed — kill it so its IP/TAP get released.
	stopVM(sandboxID)

	// Pull the just-written memory image into page cache so the FIRST fork
	// doesn't fault its working set from disk (see warmSnapshotPageCache).
	go warmOneSnapshot(snapDir)
	// One extent instead of the sparse image's thousand, so a burst of restores
	// does not queue on the source inode inside XFS (densify.go).
	if densify || compact {
		// Only when the control plane asks: densify (the template's org has
		// templateDensify) wins over compact only (templateCompact). The marker
		// lets the boot sweep finish a copy a restart cut short.
		mark := markDensifyWanted
		if !densify {
			mark = markCompactWanted
		}
		if err := mark(snapDir); err != nil {
			log.Printf("[host-agent] densify %s: marker: %v (restores keep the sparse rootfs)", templateName, err)
		} else {
			densifyTemplateRootfsAsync(templateName, snapDir)
		}
	}

	totalMs := time.Since(start).Milliseconds()
	var size int64
	filepath.Walk(snapDir, func(_ string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() {
			size += info.Size()
		}
		return nil
	})
	// The memory image's allocated bytes, which is what every clone's prefault
	// copies in (it skips holes). size counts the sparse files' lengths instead.
	var memData int64
	if fi, serr := os.Stat(filepath.Join(snapDir, "memory-ranges")); serr == nil {
		if st, ok := fi.Sys().(*syscall.Stat_t); ok {
			memData = st.Blocks * 512
		}
	}
	log.Printf("[host-agent] snapshot-template %s built in %dms (snap=%dms size=%dMB memData=%dMB keepPageCache=%v guestIp=%s)",
		templateName, totalMs, snapMs, size/1024/1024, memData/1024/1024, keepPageCache, meta.GuestIP)
	res := map[string]any{
		"path":          snapDir,
		"guestIp":       meta.GuestIP,
		"guestMac":      meta.GuestMac,
		"sizeBytes":     size,
		"memDataBytes":  memData,
		"keptPageCache": keepPageCache,
		"snapMs":        snapMs,
		"totalMs":       totalMs,
	}
	if guestSRSO != "" {
		res["guestSrso"] = guestSRSO
	}
	return res, nil
}

// restoreClone restores a fresh sandbox from a snapshot-template.
// Allocates new IP/TAP/MAC, patches the snapshot config to use them, runs
// CH --restore (memory-ranges opens MAP_PRIVATE → CoW-shared across clones),
// resumes, then sends reconfigure_net to give the guest its new IP.
//
// Returns the new IP. Hot-path latency target: <100ms.
// verifyGuestOnIP confirms a restored guest ACTUALLY applied newIP on the
// bridge before we let the sandbox be served. This is load-bearing: ingress
// (the *.sbx edge, the Kortix proxy, every health check) routes to the row's
// internal_ip, but a memory-restored guest keeps its snapshot-baked IP until
// reconfigure_net's async `ip addr flush+add` lands. If that silently fails we
// hand out a sandbox whose guest IP ≠ its routed IP and EVERY ingress request
// 502s ("upstream-closed-before-headers") forever — invisible to vsock checks,
// which are IP-independent. So we verify host→guest reachability AT newIP using
// the ARP neighbor table on the bridge: a live guest at newIP resolves to its
// MAC; a phantom IP stays FAILED/INCOMPLETE. We re-send reconfigure_net each
// round (the guest may not have applied it yet — or at all) until it lands or
// the deadline blows, at which point the caller must NOT serve this VM.
//
// refuseIP6 only shapes the re-issued request's IPv6 half (withGuestIP6).
func verifyGuestOnIP(sandboxID, newIP, newMac string, refuseIP6 bool, deadline time.Duration) error {
	end := time.Now().Add(deadline)
	var last string
	for round := 0; time.Now().Before(end); round++ {
		// Force ARP resolution: any TCP SYN to newIP makes the host kernel ARP.
		// A live guest answers (accept or RST — both fine); a phantom IP never
		// replies, so the neighbor entry stays FAILED. The guest lands newIP
		// ~10-50ms after reconfigure_net's reply, so the cadence is TIGHT
		// (150ms dial / 50ms sleep): this loop is on the spawn critical path,
		// and the previous 300/250ms rounds alone cost ~0.5-0.7s of every
		// restore_clone's wall time.
		c, derr := verifyDial(net.JoinHostPort(newIP, "8000"))
		if derr == nil {
			c.Close()
		}
		// A dial that connected or was refused got an answer from newIP, which
		// takes a resolved neighbour first: the same proof the lladdr check below
		// reads, without its `ip neigh` process (one per restore, 2-30 ms on a
		// busy host). Anything else (a timeout, an unreachable) asks the
		// neighbour table, as before.
		if verifyDialReachedGuest(derr) {
			return nil
		}
		last = strings.ToLower(strings.TrimSpace(verifyNeigh(newIP)))
		// Accept ANY resolved lladdr — NOT a specific MAC. A memory-restored guest
		// keeps the MAC its kernel cached at original boot (the snapshot's MAC),
		// not the freshly-allocated newMac CH presents on the device, so matching
		// newMac false-negatives EVERY clone. allocIP reuses addresses round-robin
		// and nothing deletes a bridge neighbour entry, so a prior tenant's stale
		// entry can also pass here; an answered dial above is the stronger proof.
		if neighResolved(last) {
			return nil
		}
		// Guest hasn't landed newIP — re-issue reconfigure_net (skip round 0:
		// the caller sent it <100ms ago; a duplicate just wastes a vsock RTT)
		// and re-probe.
		if round > 0 {
			verifyResend(sandboxID, newIP, newMac, refuseIP6)
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("guest never reachable at %s (mac %s) on %s after %s — last neigh: %q", newIP, newMac, bridgeName, deadline, last)
}

// verifyDial and verifyNeigh are verifyGuestOnIP's two probes: a TCP dial to
// the guest's new address, and the bridge's neighbour entry for it. Vars for
// tests.
var (
	verifyDial = func(addr string) (net.Conn, error) {
		return net.DialTimeout("tcp", addr, 150*time.Millisecond)
	}
	verifyNeigh = func(ip string) string {
		out, _ := exec.Command("ip", "neigh", "show", ip, "dev", bridgeName).CombinedOutput()
		return string(out)
	}
)

// verifyResend re-issues reconfigure_net from a verify round (verifyGuestOnIP and
// verifyGuestOnIPFast). A var for tests.
var verifyResend = func(sandboxID, newIP, newMac string, refuseIP6 bool) {
	_ = guestSendRaw(sandboxID, withGuestIP6(map[string]any{
		"op": "reconfigure_net", "ip": newIP, "mask": netmaskBits, "gateway": hostGwIP, "iface": "eth0", "mac": newMac,
	}, newIP, refuseIP6), 1*time.Second)
}

// verifyDialReachedGuest reports whether the dial's outcome came from the
// guest at the dialled address: it accepted, or it answered with a reset
// (ECONNREFUSED). Either needs the address resolved on the bridge and a
// responder that holds it: the premise the lladdr check below rests on, with
// its known gap. allocIP does not reserve a local template's baked IP, so a
// sibling fork still holding that IP between its bridge attach and its own
// move can answer for an address allocIP has since handed to this one. A
// timeout or an unreachable error proves nothing.
func verifyDialReachedGuest(err error) bool {
	return err == nil || errors.Is(err, syscall.ECONNREFUSED)
}

// cloneForkRootfs reflinks a snapshot template's rootfs into a warm fork's jail
// — restoreClone's equivalent of the overlay clone startVM takes on the cold arm.
//
// STRICT REFLINK, AND IT REFUSES. `--reflink=auto` is permission for GNU cp to
// fall back SILENTLY to a full byte copy (#593), and on this path that
// degradation is invisible twice over: the only timing restoreClone publishes
// used to be `ch=`, which lumped the clone in with jail setup and the CH spawn,
// so an O(size) copy and a slow reflink of the same file read identically in the
// journal — which is why the cold arm had to be made loud (startVM, main.go),
// and why the clone is timed separately here now.
//
// The cold arm keeps a loud FALLBACK where this refuses, and the asymmetry is
// deliberate rather than inconsistent: cold boot is its own last resort, so a
// spawn that works slowly must not become a spawn that fails. This path has a
// better last resort — but be precise about WHO takes it and WHEN, because the
// two halves of this paragraph used to disagree. hostHasSnapshot
// (api/sandboxes.ts) is a PLACEMENT-time check: a host that does not carry the
// snapshot is never sent the warm fork and spawns COLD instead. There is NO
// failure-time cold retry — sandbox.restore_clone is maxAttempts:1 and a
// failure sets failed-start. So on a data root that cannot reflink, the
// customer eats hard failed-starts until an operator drops the snapshot; that
// is the intended outcome of failing loudly, not an automatic recovery. The cold arm
// clones the smaller file: hostCommandPolicy records 20 GiB CAS / 50 GiB rootfs
// for tpl_01KZQFF8GS…, and node-1 has that snapshot's rootfs-template.ext4 at
// 53,687,091,200 bytes. A host that cannot reflink cannot serve the warm fork in
// any sense worth having; failing it loudly is what gets the snapshot dropped
// from that host so spawns fall back to the boot they were meant to.
//
// FOREGROUND on cloneGate. The single enqueue site for sandbox.restore_clone is
// the user's POST /v1/sandboxes — the same ternary that picks sandbox.create
// (api/sandboxes.ts) — so somebody is waiting on it, and hostCommandPolicy sizes
// both arms from one spawn deadline. Until now this was the ONE rootfs clone on
// the host outside the gate, and the biggest: node-1's ch= phase, which is this
// cp plus a few sub-ms syscalls, ran 111,891-512,091 ms on the 50 GiB templates
// (2026-08-09 and 08-12) against ~30 ms on a 20 GiB one, while every host
// command runs in its own goroutine (main.go dispatch — only
// sandbox.egress_policy is serialized), so nothing bounded two of them at once.
// Not hypothetical: inside host_commands' 7-day retention, 4 same-host pairs of
// restore_clone overlapped on distinct sandboxes, and 7 overlapped a gated
// sandbox.create/sandbox.stop on the same host.
//
// The slot covers the cp and nothing after it. The rest of restoreClone is the
// CH restore and the guest's network move, not clone I/O; holding a clone slot
// across an 8 s verifyGuestOnIP would throttle other spawns for no disk reason.
// The restore's own I/O (ondemand UFFD prefault of memory-ranges) is left
// UNGATED on purpose — bounding it is a separate decision and there is no
// measurement behind it yet.
//
// Released by defer, never after the timing line: a slot leaked on a failed
// clone ratchets the cap down until every spawn on this host blocks for ever,
// which is strictly worse than having no gate.
func cloneForkRootfs(src, dst string) (int64, error) {
	// t0 BEFORE the acquire, deliberately. main.go's cp= starts its clock before
	// its own acquire, so timing only the copy here would make the two numbers
	// mean different things in one journal — and would make the gate this change
	// just added INVISIBLE, hiding queue wait inside ch= next to jail setup and
	// the CH spawn. That ambiguity is exactly what splitting clone= out of ch=
	// was meant to remove.
	t0 := time.Now()
	cloneGate.acquire(false)
	defer cloneGate.release(false)
	out, _, _, err := runReflink("fork "+filepath.Base(filepath.Dir(dst)), false, "cp", "--reflink=always", src, dst)
	if errors.Is(err, errReflinkBusy) {
		return 0, err // saturated, not incapable — a different diagnosis from the one below
	}
	if err != nil {
		return 0, fmt.Errorf("fork reflink rootfs: reflink unavailable for %s (%w: %s) — refusing a "+
			"full byte copy of a snapshot rootfs, which moves more bytes than the cold boot this fork "+
			"was chosen over; the data root must be on a reflink-capable filesystem (XFS reflink=1)",
			src, err, strings.TrimSpace(string(out)))
	}
	return time.Since(t0).Milliseconds(), nil
}

// egress is the create-time network policy from the sandbox.restore_clone
// command, nil when the control plane sent none. Applied while the TAP is still
// off the bridge. A parameter, not a lookup: see the note above
// applyEgressPolicyToTap.
// cloneImage is a memory image restoreCloneFrom can give a new sandbox: CH's
// config.json, state.json and memory-ranges in snapDir, and the disk the image
// belongs to. A stateful template's warm snapshot is one; a stopped sandbox's
// stop snapshot is the other (memclone.go).
type cloneImage struct {
	snapDir  string // config.json, state.json, memory-ranges
	rootfs   string // the disk as it was when the memory was saved; reflinked per clone
	bakedMac string // the MAC the guest in the image believes it has
	bakedIP  string // the IP it believes it has (logs only)
	// bindBaked lets the clone's bridge port also carry the image's own IP/MAC. A
	// template's builder VM is gone, so nobody else owns that pair. A stopped
	// sandbox still owns it and may start again, so its clones never get it.
	bindBaked bool
	// thawFS: the image was taken with the guest root filesystem frozen (a stop
	// snapshot, stop_quiesce.go), so every write in the clone blocks until thawed.
	thawFS bool
	// fastNet: skip the shell MAC stamp (setGuestMAC) when the guest agent is
	// native, because its reconfigure_net sets the MAC by netlink before the
	// address (invm-agent netconfApply). Set from the restore_clone payload for
	// an org with restoreFastNet; off by default, so every other restore runs
	// the stamp exactly as before.
	fastNet bool
	// cpuHeadroom: CPUs the VM's scope may use above its vCPUs until this
	// restore's prefault is done (restore_cpu_headroom.go). Set from the
	// restore_clone payload (the control plane's flags.restore_cpu_headroom);
	// 0, the default, leaves the scope's cap as it was.
	cpuHeadroom int
	// execPriority: for execPriorityWindow after the restore is done, the control
	// plane's RPCs to it raise the VM scope's cpu.weight while they run
	// (exec_priority.go). Set from the restore_clone payload (the control
	// plane's flags.restore_exec_priority); false, the default, leaves the
	// weight as launched.
	execPriority bool
	// cpuMax: a burst VM's vCPU threads above its charge (cpu_burst.go): the
	// restore_clone payload's (the control plane's sandboxBurstVcpus), or a
	// stopped burst VM's own (stop-meta cpu_max) for a memory clone of it. Never
	// above the vCPUs the image restores with. 0 for every other clone: capped at
	// its charge, as before.
	cpuMax int
	// holesNative: CH registers only the snapshot's data with its
	// userfaultfd and the kernel serves the holes (holes_native.go). Set from
	// the restore_clone payload (the control plane's
	// flags.restore_holes_native); false, the default, registers all of guest
	// RAM, as before.
	holesNative bool
	// deferChores: the /tmp migration and the guest baseline start
	// guestChoresDelay after the restore is done, past the create's first
	// command, instead of beside it (guest_chores.go). Set from the
	// restore_clone payload (the control plane's
	// flags.restore_defer_guest_chores); false, the default, starts them at
	// once, as before.
	deferChores bool
	// hotRefine: up to this many restores of an image with a wake-up list
	// also record their misses into it (template_hot_refine.go). Set from the
	// restore_clone payload (the control plane's flags.template_hot_refine); 0,
	// the default, leaves a list as it was recorded.
	hotRefine int
	// orgID: the org the clone is for (the restore_clone payload). A mapped restore (restore_mmap.go)
	// maps the org's own image of the template, never one another org's clones map.
	orgID string
	// oneTrip: the guest's reseed, network move, env and identity go in one
	// restore_init on the readiness dial's connection, the move without a
	// link bounce, verified by the guest's own ARP (restore_one_trip.go). Set
	// from the restore_clone payload (the control plane's
	// flags.restore_one_trip); false, the default, asks as before.
	oneTrip bool
}

func restoreClone(sandboxID, templateName string, cpu, ramMb int, envVars map[string]string, egress *egresspolicy.Wire) (string, error) {
	return restoreCloneOpts(sandboxID, templateName, cpu, ramMb, envVars, egress, false, 0, false, 0, false, false, 0, "", false)
}

// restoreCloneOpts is restoreClone with the per-call options the control plane
// may send (fastNet, cpuHeadroom, execPriority, cpuMax, holesNative, deferChores, hotRefine, oneTrip: see cloneImage).
func restoreCloneOpts(sandboxID, templateName string, cpu, ramMb int, envVars map[string]string, egress *egresspolicy.Wire, fastNet bool, cpuHeadroom int, execPriority bool, cpuMax int, holesNative bool, deferChores bool, hotRefine int, orgID string, oneTrip bool) (string, error) {
	snapDir := filepath.Join(dataRoot, "snapshot-templates", templateName)
	metaBytes, err := os.ReadFile(filepath.Join(snapDir, "meta.json"))
	if err != nil {
		return "", fmt.Errorf("snapshot-template %s missing meta: %w", templateName, err)
	}
	var meta snapshotMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return "", fmt.Errorf("snap meta: %w", err)
	}
	// Every file the restore opens, before it makes a jail. A template dropped
	// under this restore (template.drop_snapshot for a re-bake, or a bake emptying
	// the dir) then fails here with nothing to undo, and the control plane boots
	// the sandbox cold instead (apps/api restoreColdFallback.ts matches this
	// message, and the meta one above, exactly).
	if err := checkSnapshotTemplateFiles(snapDir, templateName); err != nil {
		return "", err
	}
	return restoreCloneFrom(sandboxID, cloneImage{
		snapDir: snapDir, rootfs: filepath.Join(snapDir, "rootfs-template.ext4"),
		bakedMac: meta.GuestMac, bakedIP: meta.GuestIP, bindBaked: true, fastNet: fastNet,
		thawFS: meta.FsFrozen, cpuHeadroom: clampRestoreHeadroom(cpuHeadroom), execPriority: execPriority,
		cpuMax: cpuMax, holesNative: holesNative, deferChores: deferChores, hotRefine: hotRefine, orgID: orgID,
		oneTrip: oneTrip,
	}, cpu, ramMb, envVars, egress)
}

// checkSnapshotTemplateFiles reports the first file a template restore needs
// that is missing, as "snapshot-template <name> missing <file>: <stat error>".
func checkSnapshotTemplateFiles(snapDir, templateName string) error {
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs-template.ext4"} {
		if _, err := os.Stat(filepath.Join(snapDir, f)); err != nil {
			return fmt.Errorf("snapshot-template %s missing %s: %w", templateName, f, err)
		}
	}
	return nil
}

// restoreCloneFrom starts sandboxID from img: memory, processes and disk as the
// image holds them, on a new IP, MAC and TAP.
func restoreCloneFrom(sandboxID string, img cloneImage, cpu, ramMb int, envVars map[string]string, egress *egresspolicy.Wire) (string, error) {
	tStart := time.Now()
	snapDir := img.snapDir
	cfgBytes, err := os.ReadFile(filepath.Join(snapDir, "config.json"))
	if err != nil {
		return "", fmt.Errorf("read snap config: %w", err)
	}
	// A burst VM (cpu_burst.go) is capped at its threads: what it was asked for,
	// never more than this image restores with. Recorded before any launch (the
	// prelaunch below admits its scope early); every other restore clears it.
	if n := restoreBurst(sandboxID, cpu, img.cpuMax, snapshotBootVcpus(cfgBytes)); n > cpu {
		log.Printf("[host-agent] %s restore_clone: burst VM, %d vCPU threads charged as %d (image %d vCPU)", sandboxID, n, cpu, snapshotBootVcpus(cfgBytes))
	}

	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	// Only clean up a jail dir THIS call created.
	//
	// The error paths below used to os.RemoveAll(jailDir) unconditionally, and
	// MkdirAll is a no-op on a directory that already exists — so a restore for
	// a sandbox that already has a jail (a retry, or anything running
	// concurrently) would adopt the LIVE directory and then delete it on the way
	// out: rootfs, the sandbox's egress CA key, and any file another path was
	// mid-write on. That is where
	//
	//   [failed_start] inject boot environment: stage env file:
	//   open /var/platinum/data/vms/sbx_…/env: no such file or directory
	//
	// came from on 2026-08-09 — writeEnvIntoOverlay staged into a directory this
	// function had removed underneath it. Cleanup that deletes something it did
	// not create is not cleanup.
	_, jailStatErr := os.Stat(jailDir)
	createdJail := os.IsNotExist(jailStatErr)
	if err := os.MkdirAll(jailDir, chPerVMPrivateDirPerm()); err != nil {
		return "", err
	}
	// Named so the intent survives: "undo what we made", not "wipe the path".
	cleanupJailIfOurs := func() {
		if createdJail {
			_ = os.RemoveAll(jailDir)
		}
	}
	// Under PT_RESTORE_PRELAUNCH=1, CH's launcher starts now, behind a gate
	// (chprelaunch.go): PID 1 puts it in its pt-vm-* scope while the rootfs is
	// cloned and the TAP and config are made, and the spawn below only releases
	// it. Every exit before the release ends the gate (the deferred abort), and
	// its empty scope is collected. Off: the classic launch at the spawn, as before.
	var chLog *os.File
	var pre *chPrelaunch
	if restorePrelaunchEnabled() {
		chLog = rotateCHLog(jailDir)
		pre = prelaunchRestoreCH(sandboxID, cpu, ramMb, chLog)
	}
	if pre != nil {
		// A no-op after the release. In its own goroutine: an abort waits for the
		// gate to settle (its admission, or systemd-run's retries), and an early
		// failure must reach the control plane's cold-boot fallback at once.
		defer func() { go pre.abort() }()
	}
	// A warm restore cannot modify the mounted rootfs offline, but it can mint
	// the host-only key before CH starts and overlap the public trust import
	// with network reconfiguration/IP verification once the guest answers.
	// Parse here so a malformed create-time policy fails before a VM is launched.
	var guestCA *sandboxCA
	if egress != nil {
		pol, parseErr := egresspolicy.Parse(*egress)
		if parseErr != nil {
			cleanupJailIfOurs()
			return "", fmt.Errorf("parse create-time network policy: %w", parseErr)
		}
		if pol.NeedsCA() {
			guestCA, err = loadOrCreateSandboxCA(sandboxID, jailDir)
			if err != nil {
				cleanupJailIfOurs()
				return "", fmt.Errorf("egress CA: %w", err)
			}
		}
	}
	apiSock := filepath.Join(jailDir, "api.sock")
	cloneRootfs := filepath.Join(jailDir, "rootfs.ext4")
	cloneSnapDir := filepath.Join(jailDir, "snap")
	if err := os.MkdirAll(cloneSnapDir, 0755); err != nil {
		cleanupJailIfOurs()
		return "", err
	}
	// The clone's jail/snap holds symlinks to this shared template snapshot; CH
	// (PT_CH_UID user) follows them, so the shared source must be readable by it.
	// Every clone of this template runs as the same user, so sharing is fine.
	// Under PT_CH_UID_PER_VM every clone is a different uid: the template is never
	// chowned, and each clone's launch adds its own ACL entries to it (and removes
	// them when that clone's uid is released), so no clone's grant can break
	// another clone that is restoring from it at the same time.
	chownTreeForCH(snapDir)
	tJail := time.Now()

	// reflink the template rootfs (CoW — instant on XFS reflink=1)
	msClone, err := cloneForkRootfs(img.rootfs, cloneRootfs)
	if err != nil {
		cleanupJailIfOurs()
		return "", err
	}
	tCloned := time.Now()

	// Allocate fresh IP/TAP/MAC for this clone.
	ipOct, newIP, newMac, err := allocIP()
	if err != nil {
		cleanupJailIfOurs()
		return "", err
	}
	tapName := fmt.Sprintf("pt-clo-%d", ipOct)
	// Detached (not bridged) until reconfigure_net moves the guest off the baked
	// IP — lets concurrent clones of the same template run in parallel without
	// the baked-IP L2 collision that used to force per-template serialization.
	if err := setupTAPDetached(tapName, newMac); err != nil {
		releaseIP(ipOct)
		cleanupJailIfOurs()
		return "", fmt.Errorf("setupTAP: %w", err)
	}
	tTap := time.Now()

	patched, err := patchSnapshotConfig(cfgBytes, img.bakedMac, newMac, tapName, cloneRootfs, filepath.Join(jailDir, "vsock.sock"), vmRateLimitsFor(sandboxID))
	if err != nil {
		teardownTAP(tapName)
		releaseIP(ipOct)
		cleanupJailIfOurs()
		return "", err
	}
	if err := os.WriteFile(filepath.Join(cloneSnapDir, "config.json"), patched, 0644); err != nil {
		teardownTAP(tapName)
		releaseIP(ipOct)
		cleanupJailIfOurs()
		return "", err
	}
	// Symlink the heavy shared files — memory-ranges is what gives us page-sharing across clones. A
	// mapped restore (restore_mmap.go) links the org's own image of the template instead.
	mmapTarget, mmapBlocked := restoreMmapImage(img)
	for _, f := range []string{"state.json", "memory-ranges"} {
		_ = os.Remove(filepath.Join(cloneSnapDir, f))
		target := filepath.Join(snapDir, f)
		if f == "memory-ranges" {
			target = mmapTarget
		}
		if err := os.Symlink(target, filepath.Join(cloneSnapDir, f)); err != nil {
			teardownTAP(tapName)
			releaseIP(ipOct)
			cleanupJailIfOurs()
			return "", fmt.Errorf("symlink %s: %w", f, err)
		}
	}

	// The template's memory-ranges is what CH faults guest RAM from (ondemand, below). It is warmed
	// into the page cache at agent start and after a bake (warmSnapshotPageCache), but a busy host
	// can evict it later, and a restore then faults the guest's working set from disk: the first
	// fork of a cold template took 17 s to its first HTTP answer against 2.5 s warm (main.go). So
	// every restore samples the image's residency (a few ms) and, when under syncWarmHotFrac, reads
	// it in within templateRestoreWarmBudget, the resume path's sync warm with its memory guard.
	tWarm := time.Now()
	msCfg := tWarm.Sub(tTap).Milliseconds()
	// A template's own wake-up list is its hot plan (warmTemplateMemorySync); a memory clone of a stopped
	// sandbox (memclone.go) warms its image with the list CH wrote beside it, as its resume does.
	warmSync := warmTemplateMemorySync
	if !isTemplateSnapDir(snapDir) {
		warmSync = func(id, dir string, budget time.Duration) (int64, float64, string) {
			return warmStopSnapMemorySyncUntil(id, dir, budget, nil)
		}
	}
	warmRead, warmResident, warmSkip := warmSync(sandboxID, snapDir, templateRestoreWarmBudget())
	msWarm := time.Since(tWarm).Milliseconds()
	if warmRead > 0 {
		log.Printf("[host-agent] restore_clone %s: template image was %.0f%% resident; read %d MiB in %dms before the restore",
			sandboxID, warmResident*100, warmRead>>20, msWarm)
	}

	// Spawn CH with --restore. Bare flags only: memory/cpu/disk/net all come from the
	// patched config.json that CH loads via source_url=file://...
	// CH process spawn itself does NOT need the snapshot mutex — only the brief window
	// where the guest is alive at the snapshot's original IP needs serialization.
	//
	// memory_restore_mode=ondemand (patched CH v52 + cherry-pick 6ef9b586158e):
	// CH's UFFD handler lazy-loads guest RAM and background-prefaults the source
	// memory-ranges while CPUs run, so `resume` returns as soon as CH parses the
	// snapshot header instead of synchronously copying the whole image. For an
	// 8 GiB kortix template that's a ~9 s eager fault (the old prefault=on) → sub-
	// second. We deliberately do NOT pass resume=true here (unlike the stop-resume
	// path): the clone resumes EXPLICITLY under snapTemplateLock below so only one
	// clone is ever live at the snapshot's baked IP at a time. The post-restore
	// virtio-net RX stall that originally forced prefault=on is covered by
	// startGuestNetKeepalive() + the cgroup's ram*2 page-cache slack (launchCH).
	// -v: the "UFFD handler: prefault done" line is info!(); without it a
	// clone's kill could never confirm its prefault and every kill gate
	// (chkill_prefault.go) would wait out its whole budget. The jail is fresh,
	// so the extra log stays this session's.
	// A jail that already existed (a retry) may hold an earlier session's ch.log, whose
	// "prefault done" would confirm this session's prefault to pauseAndSave's gate. One session
	// per ch.log, as loadAndResume rotates it. Under PT_RESTORE_PRELAUNCH=1 it was rotated
	// before the gate started.
	if chLog == nil {
		chLog = rotateCHLog(jailDir)
	}
	args := []string{
		"-v",
		"--api-socket", apiSock,
		"--restore", "source_url=file://" + cloneSnapDir + ",memory_restore_mode=ondemand",
		"--seccomp", "true",
	}
	// A template's wake-up list for CH to replay, or a request to record it
	// (template_hot.go), after any warm of the image above. Never fails the restore.
	hot := templateHotPrepare(sandboxID, snapDir, cloneSnapDir, jailDir)
	// A replaying restore may also record its misses into the list when the
	// control plane asks (template_hot_refine.go). Never fails the restore.
	hot = templateHotRefine(sandboxID, snapDir, cloneSnapDir, jailDir, hot, img.hotRefine)
	// Holes served by the kernel when the control plane asks (holes_native.go),
	// never for a restore that records the template's list or its misses. Never fails the restore.
	holesNativePrepare(sandboxID, jailDir, img.holesNative, hot.Mode == "record" || hot.Refine)
	// The prefault on more than one thread when this host asks (prefault_threads.go),
	// never for a restore that records the template's list or its misses. Never fails the restore.
	prefaultThreadsPrepare(sandboxID, jailDir, "snap", hot.Mode == "record" || hot.Refine)
	// The guest's RAM mapped from the image instead of copied when this host asks (restore_mmap.go),
	// never for a restore that records the template's list or its misses. Never fails the restore.
	restoreMmapPrepare(sandboxID, jailDir, "snap", mmapBlocked, hot.Mode == "record" || hot.Refine)
	// Provenance for the kill gate, written before the guest can fault.
	if werr := writeFileInJail(jailDir, filepath.Base(uffdSessionMarkerPath(jailDir)), nil, 0o644); werr != nil {
		log.Printf("[host-agent] restore_clone %s: could not write the uffd-session marker (a kill mid-prefault will not wait for it): %v", sandboxID, werr)
	}
	tLaunch := time.Now()
	// The release hands the jail to CH's user (its files all exist now) and the
	// gate CH's command line: from the write on, the gate is CH, same pid, same scope.
	// A gate that refused the arguments, or died while it waited, never ran CH:
	// the classic launch takes over.
	var cmd *exec.Cmd
	launchedVia := "classic"
	if pre != nil {
		cmd, err = pre.release(args)
		launchedVia = pre.via
		if errors.Is(err, errPrelaunchGone) {
			log.Printf("[host-agent] restore_clone %s: %v; launching classic", sandboxID, err)
		}
	}
	if pre == nil || errors.Is(err, errPrelaunchArgs) || errors.Is(err, errPrelaunchGone) {
		launchedVia = "classic"
		cmd, err = startCH(sandboxID, cpu, ramMb, args, chLog)
	}
	if err != nil {
		clearUFFDSessionMarker(jailDir)
		teardownTAP(tapName)
		releaseIP(ipOct)
		cleanupJailIfOurs()
		return "", fmt.Errorf("ch restore start: %w", err)
	}
	// Track in vms[] IMMEDIATELY so sweepOrphanCH (60s ticker) doesn't kill us
	// during the api.sock-wait + template-mutex + resume window below (can be
	// hundreds of ms for 8 GB Kortix snapshots). watchCHExit also needs this
	// entry to publish failed-start if CH dies during setup.
	//
	// ip is the address allocIP reserved for THIS clone, not the snapshot's
	// baked one, from the moment the entry exists. Every failure below tears
	// down through stopVM, which releases v.ip: an entry naming the baked
	// address freed the slot of whatever holds it on this host (the snapshot's
	// source, or a neighbour since handed it) and leaked ipOct.
	epoch := bootEpochCounter.Add(1)
	vmsMu.Lock()
	vms[sandboxID] = &vmEntry{
		cmd: cmd, jailDir: jailDir, apiSock: apiSock,
		vsockCid: 0, tapName: tapName, ip: newIP, mac: newMac,
		cpu: cpu, ramMb: ramMb, epoch: epoch,
	}
	vmsMu.Unlock()
	wakePeerReconcileIfMember(sandboxID)
	go watchCHExit(sandboxID, cmd, epoch)
	tCh := time.Now()

	// Wait until CH's API ANSWERS, not until its socket file exists. The file
	// appears before CH accepts on it, and CH answers nothing until --restore
	// finishes, which under a burst of restores on one host runs past the 400 ms
	// this loop used to allow. The resume below then failed ("Error opening HTTP
	// socket: Connection refused"), was logged as a warning, and the guest stayed
	// PAUSED: the wait for its agent ran the full 20 s and the control plane
	// cold-booted the create instead (Dev h3 2026-12-04 22:27:48: a 20-create
	// burst, one restore 31.6 s; the only resume warn and the only
	// "guest unreachable post-restore" on the host in two hours).
	// waitCHAPIReady is the wait loadAndResume already uses for the same reason.
	if err := waitCHAPIReady(sandboxID, apiSock, filepath.Join(jailDir, "ch.log"), cmd.Process.Pid); err != nil {
		stopVM(sandboxID)
		return "", fmt.Errorf("restore: %w", err)
	}

	// ── NO LOCK NEEDED ──
	// The clone's TAP is detached from the bridge (setupTAPDetached above) until
	// reconfigure_net moves the guest onto its unique IP, so even though the guest
	// resumes holding the snapshot's baked IP, it is NOT on the L2 network and
	// cannot collide with any other concurrent clone of the same template. This
	// replaces the old per-template mutex that serialized resume→reconfigure for
	// every clone (the cause of multi-second stalls when 8+ clones of the same
	// template spawned on one host under burst). All control below is over vsock,
	// which is independent of the guest IP and of bridge membership.

	// CPU headroom for the restore's own prefault and fault handler, which run
	// in the VM's scope beside its vCPUs (restore_cpu_headroom.go): on before the
	// guest runs, off once this session's prefault is done. Never fails the restore.
	startRestoreCPUHeadroom(sandboxID, jailDir, cmd.Process.Pid, img.cpuHeadroom)

	// Resume: CH 51 restore comes up Paused (verified empirically). A resume
	// that fails leaves the guest paused, so fail now instead of after the 20 s
	// agent wait below: the control plane's cold-boot fallback starts at once.
	if out, err := chRemoteCtx(apiSock, 30*time.Second, "resume"); err != nil && !resumeAlreadyRunning(out) {
		stopVM(sandboxID)
		return "", fmt.Errorf("resume after restore: %w: %s", err, strings.TrimSpace(string(out)))
	}
	openVsockSock(filepath.Join(jailDir, "vsock.sock"))
	tResume := time.Now()

	// Wait for invm-agent to be reachable on this clone's vsock socket.
	// (Vsock is independent of guest IP, so the previous "snapshot's original
	// IP" race is gone — we just probe the socket the host owns.)
	// Timeout scales with the snapshot size: 8 GiB Kortix snapshots can take
	// several seconds to mmap on a cold page cache; the pt-base 256 MB
	// snapshot was always sub-second. Under a burst of restores on one host
	// (hundreds of guests resuming at once) a healthy guest's agent can take
	// longer than 5 s to listen: one of 300 swarm restores on Development
	// (2026-10-18) failed start on exactly that. A dead guest only costs the
	// wait, so the default is 20 s.
	postRestoreTimeout := 20 * time.Second
	if v := os.Getenv("PT_POST_RESTORE_TIMEOUT_S"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n < 120 {
			postRestoreTimeout = time.Duration(n) * time.Second
		}
	}
	// Retried every guestReadyDialPause, as waitForGuestReady does, not every
	// vsockRetryPause: this is a readiness wait on the restore's critical path.
	conn, err := dialGuestForSandboxWithPause(sandboxID, guestPort, postRestoreTimeout, guestReadyDialPause)
	if err != nil {
		stopVM(sandboxID)
		return "", fmt.Errorf("guest unreachable post-restore: %w", err)
	}
	tReady := time.Now()
	if img.thawFS {
		// A stop snapshot is taken with the root fs frozen; the stopped sandbox's own
		// resume thaws it (pause.go), and so must every clone of it.
		if terr := thawGuestFS(sandboxID); terr != nil {
			log.Printf("[host-agent] %s restoreCloneFrom: fs_thaw failed (%v); the guest's own %dms watchdog thaws it", sandboxID, terr, stopFreezeHoldMs)
		}
	}

	// flags.restore_one_trip (restore_one_trip.go): the reseed, the network move,
	// the env and the identity in one restore_init on this connection, the
	// guest's announcement watched for on its TAP from before the request. An
	// agent from before the op goes the old way below; a guest that does not
	// confirm its reseed is refused, as below.
	var ot *oneTrip
	var garp *garpWatch
	defer func() { garp.Close() }()
	if img.oneTrip && !restoreInitKnownOld(img) {
		if w, werr := garpWatchOpen(tapName, newIP, newMac); werr != nil {
			log.Printf("[host-agent] %s one-trip: no watch for the guest's ARP on %s (%v); the verify asks itself", sandboxID, tapName, werr)
		} else {
			garp = w
		}
		ot, err = startRestoreInit(sandboxID, conn, img, newIP, newMac, egressRefusesIP6(egress), envVars)
		switch {
		case errors.Is(err, errRestoreInitOld):
			log.Printf("[host-agent] %s one-trip: %v (the capture's agent); the old way", sandboxID, err)
			garp.Close()
			garp, err = nil, nil
		case err != nil:
			conn.Close()
			stopVM(sandboxID)
			return "", fmt.Errorf("clone hygiene: CRNG reseed refused, not serving a clone of a shared memory image: %w", err)
		}
	}
	if ot == nil {
		conn.Close()
	} else {
		// Closed after the second answer (oneTrip.wait), or here on any way out
		// before it: a failed verify, a stop.
		defer conn.Close()
	}

	// Clone hygiene, FIRST: every clone of this snapshot resumed the same
	// kernel CRNG, machine-id and host keys (clone_hygiene.go). Before the TAP
	// joins the bridge and before anything else talks to the guest, so nothing
	// it hands out is drawn from the shared state. Refused rather than served:
	// a clone that cannot be reseeded would hand its user the same keys,
	// tokens and UUIDs as every sibling, and nothing downstream could tell.
	// The control plane falls back to a cold boot of the same sandbox
	// (restoreColdFallback.ts), whose CRNG is its own.
	// The new machine-id and host keys are made alongside the network steps
	// below and waited for before the clone is reported running.
	var finishHygiene func() hygieneOutcome
	nativeAgent := ot != nil
	if ot != nil {
		finishHygiene = ot.hygiene
	} else if finishHygiene, nativeAgent, err = startCloneHygiene(sandboxID, hygieneSharedImage); err != nil {
		stopVM(sandboxID)
		return "", fmt.Errorf("clone hygiene: CRNG reseed refused, not serving a clone of a shared memory image: %w", err)
	}
	tHygiene := time.Now()

	// Trust installation is necessary before the credential can arm, but it is
	// independent of the mandatory MAC/IP move and reachability gate below.
	// Run both at once so the CA does not become a second readiness phase.
	var caInstall <-chan error
	if guestCA != nil && !caPreparedForBoot(sandboxID, guestCA) {
		done := make(chan error, 1)
		go func() { done <- installCAInGuest(sandboxID, guestCA) }()
		caInstall = done
	}

	// Stamp the unique per-clone MAC BEFORE reconfigure_net (so the IP lands on it).
	// Stateful clones share the snapshot's baked MAC otherwise → bridge can only
	// unicast to one of them and the rest stall on inbound. Synchronous + idempotent.
	//
	// For an org with restoreFastNet (img.fastNet) and a native agent, the
	// stamp is skipped: reconfigure_net below sets the MAC by netlink before the
	// address (invm-agent netconfApply). The shell stamp forks sh, two cats and
	// three ip in the guest: on Dev (2026-12-05) reconf= was 110-183 ms of a
	// 241-315 ms restore.
	//
	// A one-trip guest has moved already (restore_init's first answer).
	moved := ot != nil && ot.moved
	reconfSends := 0
	if !moved {
		if !(img.fastNet && nativeAgent) {
			setGuestMAC(sandboxID, newMac)
		}

		// Send reconfigure_net (host-agent reads only the OK reply; the actual ip flush+add
		// runs in a goroutine on the guest side AFTER the reply is sent).
		cfg := withGuestIP6(map[string]any{"op": "reconfigure_net", "ip": newIP, "mask": netmaskBits, "gateway": hostGwIP, "iface": "eth0", "mac": newMac}, newIP, egressRefusesIP6(egress))
		if reconfSends, err = guestSendRetryN(sandboxID, cfg, reconfigureNetBudget); err != nil {
			stopVM(sandboxID)
			return "", fmt.Errorf("reconfigure_net: %w", err)
		}
	}
	tReconf := time.Now()
	// flags.restore_net_fast_verify (restore_net_fast.go): the settle starts now,
	// in the guest, and waits there for newIP itself. A one-trip move needs no
	// settle: its link never went down, or its agent settled it before IPv4.
	fastNetMove := restoreNetFastVerify.Load() && !moved
	var earlySettle *earlyNetSettle
	if fastNetMove {
		earlySettle = startGuestNetSettleEarly(sandboxID, newIP, reconfSends)
	}

	// Guest is now (asynchronously) flushing the baked IP and adding newIP. Join
	// the TAP to the bridge so the guest reaches the L2 network already at its
	// unique IP — no baked-IP collision window ever exists on the bridge.
	// verifyGuestOnIP below forces ARP resolution of newIP (the guest's gratuitous
	// ARP from reconfigure_net fired while detached, so the host re-resolves here).
	// Bind the new pair AND the snapshot's baked pair: reconfigure_net has
	// replied but the guest flushes and re-adds its address asynchronously, so
	// the frames verifyGuestOnIP is about to provoke may still carry the baked
	// source. See attachTAPBridge.
	// Create-time network policy for a warm fork, applied while the TAP is still
	// DETACHED from the bridge — so, exactly as on the cold path, a locked-down
	// sandbox never has a route out. The policy is keyed on newIP, which the
	// guest is in the middle of moving onto, so it has to be installed before
	// the interface joins the segment rather than after.
	var steps attachSteps
	tStep := time.Now()
	if egress != nil {
		if err := applyEgressPolicyToTap(sandboxID, tapName, newIP, *egress); err != nil {
			stopVM(sandboxID)
			return "", fmt.Errorf("apply create-time network policy: %w", err)
		}
	}
	steps.egress = time.Since(tStep)
	attachTimings.Store(tapName, &steps) // attachTAPBridge fills in its bindings' and join's times
	// The lock order this attach ran under (netlocks_create_first.go), for the
	// TOTAL line's netlocks=.
	netLocksAt := netLocksLabel()

	binds := []l2iso.Binding{{IP: newIP, MAC: newMac}}
	// A one-trip guest has left the baked pair before the attach: only its own is bound.
	if bakedIP, _, ok := l2iso.MACToIP(img.bakedMac); ok && img.bindBaked && !moved {
		binds = append(binds, l2iso.Binding{IP: bakedIP, MAC: img.bakedMac})
	}
	// Bound to the NEW address only: the baked one is the source sandbox's,
	// and mapping it here would take its counter's element away.
	tStep = time.Now()
	meterBindTap(sandboxID, tapName, newIP)
	steps.meter, tStep = time.Since(tStep), time.Now()
	rcRelayEnsure(sandboxID, newIP)
	steps.relay = time.Since(tStep)
	if err := attachTAPBridge(tapName, binds...); err != nil {
		attachTimings.Delete(tapName)
		stopVM(sandboxID)
		return "", fmt.Errorf("attach tap to bridge: %w", err)
	}
	tAttached := time.Now()
	log.Print(steps.line(sandboxID))

	// HARD gate: confirm the guest actually owns newIP on the bridge before this
	// spare can be claimed. reconfigure_net is fire-and-forget (replies before
	// the guest's async flush+add); without this verify a silently-failed
	// reconfigure leaves the guest on its snapshot-baked IP while the row/edge
	// use newIP → every ingress request 502s. Fail the clone so the pool reaps +
	// rebuilds rather than serving an unreachable spare.
	var oneTripVerify fastVerifyResult
	if moved {
		// The same gate, passed by the guest's own announcement when it was seen,
		// else by the fast verify's dial and probes. No settle (above).
		oneTripVerify, err = verifyGuestOnIPFastOpts(sandboxID, tapName, newIP, newMac, egressRefusesIP6(egress), 8*time.Second,
			fastVerifyOpts{announced: garp.Seen(), portReady: func() bool { return tapForwarding(tapName) }, liveMAC: true})
		if err != nil {
			stopVM(sandboxID)
			return "", fmt.Errorf("restoreClone IP verify: %w", err)
		}
	} else if fastNetMove {
		// The same gate, with the guest asked for newIP every few ms, and the
		// settle that started at the reconfigure joined here.
		vr, err := verifyGuestOnIPFast(sandboxID, tapName, newIP, newMac, egressRefusesIP6(egress), 8*time.Second)
		if err != nil {
			stopVM(sandboxID)
			return "", fmt.Errorf("restoreClone IP verify: %w", err)
		}
		logRestoreNetFast(sandboxID, vr, finishGuestNetSettle(sandboxID, earlySettle, vr))
	} else {
		if err := verifyGuestOnIP(sandboxID, newIP, newMac, egressRefusesIP6(egress), 8*time.Second); err != nil {
			stopVM(sandboxID)
			return "", fmt.Errorf("restoreClone IP verify: %w", err)
		}
		waitGuestNetSettled(sandboxID)
	}
	// The guest has proved it owns newIP: immediately withdraw the temporary
	// baked template address binding so tenant code cannot source packets from
	// bakedIP to bypass newIP's egress firewall, proxy redirects, or metering
	// during the 60 s reconcile window.
	if len(binds) > 1 {
		removeTapBindings(tapName, binds[1:]...)
	}
	tSettled := time.Now()

	// Land the sandbox's env in the GUEST's /etc/pt-env before this clone is
	// reported running. The snapshot's file carries only the BUILDER env and
	// the control plane's post-running push lands seconds late — in that
	// window the resumed guest's readiness/adoption logic reads stale env
	// (caught live 2026-06-12: health reported ready with no session branch
	// and the frontend stormed a tokenless daemon). Must go THROUGH the
	// resumed kernel — mutating the ext4 offline under a memory-restored
	// guest desyncs its page cache (verified: 77s ready + crawling probes).
	// A one-trip guest wrote it in-process (its second answer); a write it
	// reports missing is made the old way.
	if ot == nil || !ot.envSent || !ot.envWritten() {
		if err := writeGuestEnv(sandboxID, envVars); err != nil {
			log.Printf("[host-agent] %s restoreClone env write: %v (CP post-push will cover)", sandboxID, err)
		}
	}
	tEnv := time.Now()
	if caInstall != nil {
		if err := <-caInstall; err != nil {
			stopVM(sandboxID)
			return "", fmt.Errorf("install egress CA during restore: %w", err)
		}
		markGuestCAReady(sandboxID, guestCA)
	}
	tCA := time.Now()
	// The identity half of the clone hygiene, started right after the reseed.
	tIdentity := time.Now()
	finishHygiene()
	msIdentityWait := time.Since(tIdentity).Milliseconds()
	if ot != nil {
		logRestoreOneTrip(ot, oneTripVerify)
	}

	// Fix the frozen guest clock on every warm-pool restore (see guestSyncClock)
	// and start the net keepalive that works around the CH-v52 missed-RX-interrupt
	// stall (see startGuestNetKeepalive — the actual cause of the Platinum-only
	// slow spawns). Both are best-effort and MUST NOT gate the spawn: the
	// keepalive launcher alone sleeps 0.5s in-guest (setsid race guard), and
	// together they added ~0.6s of synchronous tail to EVERY restore_clone.
	// Run them in the background; the 30s ensureNetKeepalives sweep re-covers
	// any launch that loses a race with the first user exec. The /tmp migration
	// and the guest baseline start with them, or past the create's first
	// command with deferChores (guest_chores.go).
	go func() {
		guestSyncClock(sandboxID)
		go startGuestNetKeepalive(sandboxID)
		startGuestChores(sandboxID, epoch, img.deferChores)
	}()

	// The restore is done and the control plane is told running next: for the
	// guest's first execPriorityWindow, the RPCs it relays to it (a create's first
	// commands) outrank the host's background work (exec_priority.go). Never
	// fails the restore.
	if img.execPriority {
		grantExecPriority(sandboxID, cmd.Process.Pid, execPriorityWindow)
	}

	// clone= is broken out of ch= because the two cannot be told apart from the
	// outside and one of them is the whole cost: ch=507791ms on node-1
	// 2026-08-12 was the 50 GiB reflink, not the CH spawn, and every diagnosis of
	// those commands had to assume which.
	log.Printf("[perf] %s restoreClone TOTAL=%dms ch=%dms clone=%dms warm=%dms(%s) jail=%dms tapup=%dms cfg=%dms hot=%dms launch=%dms resume=%dms ready=%dms reseed=%dms reconf=%dms identity_wait=%dms attach=%dms net=%dms env=%dms ca=%dms scope=%s netlocks=%s (oldIp=%s newIp=%s tap=%s)",
		sandboxID,
		time.Since(tStart).Milliseconds(),
		tCh.Sub(tStart).Milliseconds(),
		msClone,
		msWarm, warmSkipLabel(warmRead, warmSkip),
		// The rest of ch= besides clone and warm, in order (each rounded down, so
		// the seven come to ch= within a few ms): jail= the config read, egress
		// policy, sandbox CA, jail and template chown; tapup= the IP and the
		// detached TAP; cfg= the config patch; hot= the hot-page prepare and the
		// uffd marker; launch= startCH (its systemd scope) and the vms[] entry.
		tJail.Sub(tStart).Milliseconds(),
		tTap.Sub(tCloned).Milliseconds(),
		msCfg,
		tLaunch.Sub(tWarm).Milliseconds()-msWarm,
		tCh.Sub(tLaunch).Milliseconds(),
		tResume.Sub(tCh).Milliseconds(),
		tReady.Sub(tResume).Milliseconds(),
		tHygiene.Sub(tReady).Milliseconds(),
		tReconf.Sub(tHygiene).Milliseconds(),
		msIdentityWait,
		// What follows reconf, untimed until 2026-12-10, when it was ~250 ms at p50
		// and up to ~1 s under a c100 burst: the TAP's policy and bridge join, then
		// net = the IP verify (ARP) and the link settle together (the settle must
		// follow the verify directly, TestEveryRestoreVerifyIsFollowedByTheSettleWait;
		// it logs its own wait; with flags.restore_net_fast_verify it starts at the
		// reconfigure and is joined after the verify, and the net-fast line above
		// splits the two), the env write and the egress CA. With flags.restore_one_trip
		// (restore_one_trip.go) reseed= is restore_init's first answer (the reseed and
		// the guest's move), reconf= is ~0, net= has no settle, and env= waits for the
		// second answer (env and identity); the one-trip line above splits them.
		tAttached.Sub(tReconf).Milliseconds(),
		tSettled.Sub(tAttached).Milliseconds(),
		tEnv.Sub(tSettled).Milliseconds(),
		tCA.Sub(tEnv).Milliseconds(),
		// How CH got its scope: classic (systemd-run at the spawn, launch= holds
		// the whole scope job), or a prelaunched gate admitted native or by
		// systemd-run (launch= is what the release still waited for).
		launchedVia,
		// first: this attach's meterBindTap and bridge staging went ahead of
		// queued TAP teardowns; fifo: it waited its turn behind them.
		netLocksAt,
		img.bakedIP, newIP, tapName,
	)
	return newIP, nil
}

// rotateCHLog starts this session's ch.log, keeping the previous one as ch.log.prev.
func rotateCHLog(jailDir string) *os.File {
	_ = os.Rename(filepath.Join(jailDir, "ch.log"), filepath.Join(jailDir, "ch.log.prev"))
	return openLogShared(jailDir, "ch.log")
}

// patchSnapshotConfig rewrites the net device's tap+mac and the disk path in a CH config.json.
// Forces memory.mergeable=false to override any mergeable=true value baked into
// older snapshot config.json files. CH v52 rejects mergeable+shared with
// InvalidSharedMemoryWithMergeable at parse time, so a single legacy snapshot
// can fail every restore against it. Modest KSM-dedup loss for restore
// correctness — the right trade.
// Any virtio-fs device is dropped: no fs backend is ever running at restore
// time, and CH aborts the whole restore on a device whose vhost-user socket
// cannot be connected.
// The NIC's and guest disks' rate limiters are set to lim
// (applyVMRateLimitsToSnapConfig): the caller passes vmRateLimitsFor(sandboxID),
// this host's PT_VM_* flags with the sandbox's own disk numbers when its org
// has them (vm_disklimits.go).
// The root disk file's direct field follows flags.root_disk_direct
// (applyRootDiskDirectToSnapConfig), checked against the file at newDiskPath:
// every caller has cloned it by then, and a missing file keeps the config's.
func patchSnapshotConfig(cfg []byte, oldMac, newMac, newTap, newDiskPath, newVsockSock string, lim vmRateLimits) ([]byte, error) {
	var c map[string]any
	if err := json.Unmarshal(cfg, &c); err != nil {
		return nil, fmt.Errorf("config json: %w", err)
	}
	if mem, ok := c["memory"].(map[string]any); ok {
		mem["mergeable"] = false
	}
	if nets, ok := c["net"].([]any); ok {
		for _, n := range nets {
			nm, _ := n.(map[string]any)
			if nm == nil {
				continue
			}
			nm["tap"] = newTap
			nm["mac"] = newMac
			delete(nm, "host_mac")
		}
	}
	if disks, ok := c["disks"].([]any); ok && len(disks) > 0 {
		if d, ok := disks[0].(map[string]any); ok {
			d["path"] = newDiskPath
		}
	}
	// Vsock device must point at this clone's socket (snapshot has the source
	// sandbox's path embedded; if we don't override it, the restored VM tries
	// to bind a socket at the source's jail dir — fails or, worse, collides).
	if newVsockSock != "" {
		if vs, ok := c["vsock"].(map[string]any); ok {
			vs["socket"] = newVsockSock
		}
	}
	// A snapshot captured from an older agent can carry a virtio-fs device
	// whose socket points at a daemon that no longer exists; CH aborts the
	// restore with CreateVirtioFs(VhostUserConnect(SocketConnect: NotFound)).
	delete(c, "fs")
	// This host's per-sandbox speed limits, not the ones the template or source
	// was captured under (vm_ratelimit.go): a warm-pool create is this restore.
	if applyVMRateLimitsToSnapConfig(c, lim) {
		log.Printf("[host-agent] clone/restore config: rate limits %s", lim)
	}
	// The root disk file's I/O mode, buffered or direct=on, as the flag says
	// now, not as the template or source was captured (root_disk_direct.go).
	applyRootDiskDirectToSnapConfig(c)
	// Serial / debug-console / console: snapshot carries the BUILDER's host
	// paths (e.g. serial.file=.../sbx_builder/console.log when PT_SERIAL_LOG=1).
	// On clone restore CH tries to open those paths and fails with NotFound.
	//
	// Critical: only PRESERVE the device's existing mode (don't promote Off→File).
	// The snapshot's saved device state has fixed PCI slot assignments; flipping
	// a device from Off to File adds a NEW PCI device that collides with what
	// the saved state expects → "AlreadyInUsePciDeviceSlot(1)" CH restore fail.
	//
	// For mode=File devices (typically `serial`), we MUST keep them File-backed
	// AND point them at a sink that never blocks. Reasoning: with a File-mode
	// serial in the snapshot, the guest kernel's tty driver queues bytes to the
	// virtio queue; CH drains the queue and write(2)s to the file. If we change
	// to mode=Off, CH stops draining → guest queue fills → guest's write() to
	// /dev/console blocks on `iterate_tty_write`. Bun's s6-overlay services
	// inherit /dev/console for stdout/stderr; once Bun's main thread blocks in
	// a write, the JS event loop freezes (TCP listener accepts but no handler
	// ever runs). Verified empirically with kortix-master pid 637.
	//
	// Solution: keep mode=File but rewrite the file path to /dev/null so CH
	// always-succeeds drains the queue without keeping any disk state.
	for _, key := range []string{"serial", "console", "debug_console"} {
		if d, ok := c[key].(map[string]any); ok {
			if mode, _ := d["mode"].(string); mode == "File" {
				d["file"] = "/dev/null"
			} else {
				// Was Off (or Pty/Tty/Socket) in the snapshot — leave as-is.
				// Just clear the stale builder file/socket reference.
				d["file"] = nil
				d["socket"] = nil
			}
		}
	}
	out, err := json.Marshal(c)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// stripSnapshotFSDevices removes any virtio-fs device from a freshly captured
// snapshot config. A VM launched by an older agent may still carry a
// hot-plugged fs device; publishing it would leave a snapshot whose restore
// depends on a daemon this agent never starts. The caller treats a parse/write
// failure as an explicit failed snapshot and resumes the guest instead of
// publishing it.
func stripSnapshotFSDevices(cfgPath string) (bool, error) {
	dir, base := filepath.Dir(cfgPath), filepath.Base(cfgPath)
	b, err := readFileInJailCapped(dir, base, 4<<20)
	if err != nil {
		return false, fmt.Errorf("read snapshot config: %w", err)
	}
	var c map[string]any
	if err := json.Unmarshal(b, &c); err != nil {
		return false, fmt.Errorf("parse snapshot config: %w", err)
	}
	if _, ok := c["fs"]; !ok {
		return false, nil
	}
	delete(c, "fs")
	out, err := json.Marshal(c)
	if err != nil {
		return false, fmt.Errorf("encode snapshot config: %w", err)
	}
	tmpName := base + ".fs-strip.new"
	tmp := filepath.Join(dir, tmpName)
	_ = os.Remove(tmp)
	if err := writeFileInJail(dir, tmpName, out, 0o600); err != nil {
		return false, fmt.Errorf("write sanitized snapshot config: %w", err)
	}
	if err := os.Rename(tmp, cfgPath); err != nil {
		_ = os.Remove(tmp)
		return false, fmt.Errorf("install sanitized snapshot config: %w", err)
	}
	return true, nil
}

// prepGuestForSnapshot asks invm-agent to sync + drop_caches + zero-touch free RAM.
// Best-effort — silently skips if the guest agent isn't reachable. Cuts per-clone
// unique bytes ~30-40 % by giving KSM more zero pages to dedup across clones.
func prepGuestForSnapshot(sandboxID string) {
	_ = guestSendRaw(sandboxID, map[string]any{"op": "prep_snapshot"}, 5*time.Second)
}

// templatePageCacheV is advertised on every heartbeat (volBeatFields): this agent
// honours keepPageCache and marks the snapshots it baked that way. The control
// plane re-bakes, once, a browser template snapshot that a host with it reports
// without the mark: one an older agent baked with the cache dropped
// (seedBaker.ts pageCacheRebakeStep).
const templatePageCacheV = 1

// pageCacheKeptFile, in a snapshot-template dir, marks an image taken with the
// guest page cache kept (keepPageCache). scanSnapshotTemplates reports it.
const pageCacheKeptFile = "page-cache-kept"

func markPageCacheKept(snapDir string) error {
	return os.WriteFile(filepath.Join(snapDir, pageCacheKeptFile), nil, 0o644)
}

// templateSnapshotReq is the template.snapshot command's payload (seedBaker.ts
// templateSnapshotPayload).
type templateSnapshotReq struct {
	SandboxID    string `json:"sandboxId"`
	TemplateName string `json:"templateName"`
	// KeepPageCache: snapshot the builder with its guest page cache (prepTemplateGuest).
	// The seed baker sets it for the browser templates. Absent (an older control
	// plane, every other template) is false, the drop as before.
	KeepPageCache bool `json:"keepPageCache"`
	// Densify the capture's rootfs after the snapshot (densify.go). Set by the
	// control plane for an org with templateDensify; absent = no.
	Densify bool `json:"densify"`
	// Compact it only: holes kept, never dense (densify.go compactWantedMarker).
	// Set by the control plane, without densify, for flags.template_compact or
	// an org with templateCompact; absent = no. An older agent ignores it.
	Compact bool `json:"compact"`
	// ZeroHoles: punch the memory image's all-zero page runs to holes
	// (template_zero_holes.go). Set by the control plane for
	// flags.template_zero_holes or an org with templateZeroHoles; absent = no.
	// An older agent ignores it.
	ZeroHoles bool `json:"zeroHoles"`
}

// prepTemplateGuest readies a template builder's guest for its snapshot.
//
// The default is prepGuestForSnapshot: sync, drop_caches=3, then touch and free
// 64 MiB, so clones would have zero pages for KSM to merge. KSM is off: every
// clone runs mergeable=false (patchSnapshotConfig), and CH v52 refuses mergeable
// with shared=on. Nor does the drop make the image smaller. A builder boots
// without the free-page-reporting balloon (liveResize:false opts it out,
// freePageReportingArgs), so CH writes every page the guest ever touched: the
// dropped pages ship in the image as stale data, and the guest only loses its
// index to them.
//
// What the drop costs is every clone's first reads. A browser template's builder
// starts Chromium once so its files are in the page cache (apps/api
// browsers/image.ts CAPTURE_HOLD). Dropped, each clone reads them again from its
// own reflinked rootfs, a new inode whose host page cache no other clone shares,
// so from NVMe: ~196 MB and 1.5 s on its first Chromium start, and with 10
// creates at once on one host the guests spent 59% of their time in IO wait (p50,
// up to 80%) and the first CDP answer took 6.8 s p50 (Dev, 2026-12-03). Kept,
// those pages are in the template's memory image, one file in the host page
// cache that every clone faults from (warmOneSnapshot reads it in after the bake).
//
// keepPageCache keeps them: a plain sync (what stopDiskOnly sends), so the
// rootfs copy holds what the guest wrote, and nothing dropped. The image holds
// the same pages either way; the prefault (CH patch 0004) skips only holes.
func prepTemplateGuest(sandboxID string, keepPageCache bool) {
	if keepPageCache {
		templatePrepSync(sandboxID)
		return
	}
	templatePrepDropCache(sandboxID)
}

// The two preps, as variables so a test can see which one ran.
var (
	templatePrepDropCache = prepGuestForSnapshot
	templatePrepSync      = syncGuestForSnapshot
)

// syncGuestForSnapshot flushes the guest's dirty pages to its disk and keeps its
// page cache. Best-effort like prepGuestForSnapshot: a guest that does not answer
// is snapshotted anyway, and says so.
func syncGuestForSnapshot(sandboxID string) {
	out, err := guestExec(sandboxID, []string{"sh", "-c", "sync"}, 10*time.Second)
	if m, ok := out.(map[string]any); err == nil && ok {
		if rc, _ := m["exit_code"].(int); rc != 0 {
			err = fmt.Errorf("exit %d: %v", rc, m["stderr"])
		}
	}
	if err != nil {
		log.Printf("[host-agent] snapshot-template %s: guest sync failed (%v); snapshotting anyway", sandboxID, err)
	}
}

// writeGuestEnv lands KEY=VALUE lines at /etc/pt-env inside the running
// guest (vsock exec, base64 payload so values survive the shell). Used by
// restoreClone so per-sandbox env is visible to the resumed daemon's pollers
// BEFORE the sandbox is reported running.
func writeGuestEnv(sandboxID string, env map[string]string) error {
	if len(env) == 0 {
		return nil
	}
	if bootsFromVolume(sandboxID) {
		kv, rejected := validBootEnv(env)
		reportRejectedEnvKeys(sandboxID, "the host", rejected)
		return runEnv(sandboxID, runEnvRequest{Env: kv, RunEnvSet: true}) // bootenv.go
	}
	// Multiline values (e.g. the Slack initial prompt) are base64-encoded into a
	// single /etc/pt-env line via buildPtEnvFile so they survive intact instead of
	// being silently dropped — pt-init / pt-apply-env decode the !b64! marker.
	body := buildPtEnvFile(env)
	if len(body) == 0 {
		return nil
	}
	var b strings.Builder
	b.WriteString(body)
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		return fmt.Errorf("dial guest: %w", err)
	}
	defer conn.Close()
	script := guestEnvWriteScript(base64.StdEncoding.EncodeToString([]byte(b.String())), env)
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: []string{"sh", "-c", guestPathPrefix + script}}); err != nil {
		return fmt.Errorf("exec write: %w", err)
	}
	var r guestResp
	if err := readJSON(conn, &r, 3*time.Second); err != nil {
		return fmt.Errorf("exec read: %w", err)
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("env write exit=%d err=%s", r.ExitCode, r.Error)
	}
	return nil
}

// guestEnvWriteScript writes the base64 env file to /etc/pt-env and, for a
// browser's env, the guard's kind in the same exec (guest_guard.go
// guestEnvGuardKind): the control plane rewrites /etc/pt-env right after a
// restore, and a baseline reading it then could miss the browser's keys.
//
// The env goes to a temp file, then a rename: a restored browser's guest reads this file while it
// is written, and a truncate-then-write gave it a torn file (no fingerprint; e2e 2026-12-03).
// A write that fails part-way removes its temp file: it holds the env, and the snapshot scrub
// cleans /etc/pt-env, not this name. A failed write exits 1 before the guard's kind, which never
// fails the exec itself.
func guestEnvWriteScript(enc string, env map[string]string) string {
	return fmt.Sprintf("{ printf '%%s' '%s' | base64 -d > /etc/pt-env.new && mv -f /etc/pt-env.new /etc/pt-env; } || { rm -f /etc/pt-env.new; exit 1; }", enc) + guestEnvGuardKind(env)
}

// guestSyncClock sets the guest's wall clock to the host's current time on
// restore, and logs the guest's before/after epochs read back from inside the
// VM — definitive proof the fix landed.
//
// Why: a memory-restored CH microVM resumes with its clock FROZEN at snapshot
// time (the guest's clocksource is `tsc`, which does not advance across a
// restore; kvm-clock is available but the kernel didn't select it). A clone is
// thus minutes-to-hours behind real time, which corrupts TLS not-before/expiry
// checks, JWT validation, log timestamps, and scheduled work. `date -s` runs as
// root via the invm-agent, and the corrected clock then advances normally off
// the TSC. Best-effort: a failure just leaves the old behavior, never blocks
// the restore. NOTE: this is a real correctness fix but is NOT the cause of the
// slow spawns — that is the virtio-net missed-RX-interrupt handled by
// startGuestNetKeepalive.
//
// The verdict is the guest's own after-reading against the host clock, never
// the exit status: busybox `date -s` exits 0 when the set is refused, and the
// shell's exit status is printf's anyway. See clockSyncScript for what the old
// exit=0 lines were hiding.
func guestSyncClock(sandboxID string) {
	syncGuestClock(sandboxID, 0)
}

// guestClockDriftMax is how far a running guest's clock may wander before the
// periodic pass steps it. `date -s` takes whole seconds only (busybox rejects
// a fraction), so every set lands up to a second behind the host; stepping a
// guest that is already within a second would knock its clock BACKWARD each
// pass. Two seconds is the smallest gap whose correction is always forward
// for a guest that runs slow, which is every guest measured.
const guestClockDriftMax = 2 // seconds

// resyncDriftedGuestClocks steps every local guest whose clock has drifted
// guestClockDriftMax or more from the host's. Guests run no NTP, so one that
// is never paused still drifts on its own: ~14 ppm on every prod host on
// 2026-10-05, a minute behind after seven weeks up. Resumes and snapshots
// resync on their own; this covers a guest that just keeps running. Per-VM
// concurrent, so one frozen guest cannot stall the pass.
func resyncDriftedGuestClocks() {
	vmsMu.Lock()
	ids := make([]string, 0, len(vms))
	for id := range vms {
		if isWarmBuilder(id) { // snapshot_warm.go: its guest is every warm clone's
			continue
		}
		ids = append(ids, id)
	}
	vmsMu.Unlock()
	for _, id := range ids {
		go syncGuestClock(id, guestClockDriftMax)
	}
}

// syncGuestClock sets the guest clock to the host's when it is minDrift or
// more seconds off; 0 always sets. A pass that leaves an in-sync guest
// untouched logs nothing.
func syncGuestClock(sandboxID string, minDrift int64) {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		log.Printf("[host-agent] %s clock-sync dial: %v", sandboxID, err)
		return
	}
	defer conn.Close()
	syncGuestClockOn(sandboxID, conn, minDrift)
}

// clockSyncOutcome is what one sync did, for the log line and for tests.
type clockSyncOutcome struct {
	mode    string // "native" (the guest's clock_set op) or "script" (an old guest)
	stepped bool
	skewNs  int64 // native: the guest's after-reading minus the host's clock at that moment
	rttNs   int64
	ok      bool
	logged  bool
}

// clockNativeTolerance is how far a native set may land from the host's clock
// and still count as precise. One vsock round trip is ~0.1-2 ms; the second
// pass corrects for half of it.
const clockNativeTolerance = int64(50 * time.Millisecond)

// syncGuestClockOn runs one sync on an open guest connection.
//
// It first asks for the guest's clock_set op (invm-agent with the "clock_set"
// cap): one clock_settime(2) with nanoseconds, a few ms instead of the ~223 ms
// mean of the old `sh -lc` + three busybox `date` processes (prod 2026-10-16,
// guest-ready-0216.md), and precise instead of up to 1 s behind. The guest
// sets the time the host SENT, so it lands one one-way delay behind; when that
// residual is over 1 ms a second pass sends now + half the measured round trip.
//
// A guest whose agent predates the op answers "unknown op" and gets the old
// script on the SAME connection (no second dial), run with `sh -c`: a login
// shell (`-lc`) sourced the template's profile, which on templates that print
// from it (the twin's conda image) broke the output parse into result=FAILED
// on every resume, and cost a profile's worth of time on all the others.
func syncGuestClockOn(sandboxID string, conn net.Conn, minDrift int64) clockSyncOutcome {
	if out, err := clockSetNative(conn, minDrift); err == nil {
		if out.stepped || !out.ok {
			result := "ok"
			if !out.ok {
				result = "FAILED"
			}
			log.Printf("[host-agent] %s clock-sync native skew_us=%d rtt_us=%d stepped=%t result=%s",
				sandboxID, out.skewNs/1000, out.rttNs/1000, out.stepped, result)
			out.logged = true
		}
		return out
	} else if !strings.Contains(err.Error(), "unknown op") {
		// A guest that knows the op but failed it (EPERM in an odd
		// container, a read timeout) still gets the script.
		log.Printf("[host-agent] %s clock-sync native: %v; falling back to the script", sandboxID, err)
	}
	out := clockSyncOutcome{mode: "script"}
	// Read after the native attempt, so its round trip does not land a stale time.
	now := time.Now().UTC().Unix()
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: []string{"sh", "-c", clockSyncScript(now, minDrift)}}); err != nil {
		log.Printf("[host-agent] %s clock-sync write: %v", sandboxID, err)
		return out
	}
	var r guestResp
	if err := readJSON(conn, &r, 3*time.Second); err != nil {
		log.Printf("[host-agent] %s clock-sync read: %v", sandboxID, err)
		return out
	}
	before, after, ok := parseClockSync(r.Stdout)
	out.ok = ok && clockSynced(now, after)
	if ok && minDrift > 0 && now-before < minDrift && before-now < minDrift && out.ok {
		return out
	}
	out.stepped = true
	result := "ok"
	if !out.ok {
		result = "FAILED"
	}
	log.Printf("[host-agent] %s clock-sync host_now=%d guest[before after]=%q exit=%d err=%q stderr=%q result=%s",
		sandboxID, now, strings.TrimSpace(r.Stdout), r.ExitCode, r.Error, strings.TrimSpace(r.Stderr), result)
	out.logged = true
	return out
}

type clockSetReq struct {
	Op         string `json:"op"`
	UnixNs     int64  `json:"unix_ns"`
	MinDriftNs int64  `json:"min_drift_ns,omitempty"`
}

type clockSetResp struct {
	OK            bool   `json:"ok"`
	Error         string `json:"error,omitempty"`
	ClockBeforeNs int64  `json:"clock_before_ns,omitempty"`
	ClockAfterNs  int64  `json:"clock_after_ns,omitempty"`
	ClockStepped  *bool  `json:"clock_stepped,omitempty"`
}

// clockSetNative calls clock_set, then corrects once for the one-way delay.
// The error is the guest's own when it does not know the op ("unknown op").
func clockSetNative(conn net.Conn, minDrift int64) (clockSyncOutcome, error) {
	call := func(target, minDriftNs int64) (clockSetResp, time.Time, time.Time, error) {
		var r clockSetResp
		t0 := time.Now()
		if target == 0 {
			target = t0.UnixNano()
		}
		if err := writeJSON(conn, clockSetReq{Op: "clock_set", UnixNs: target, MinDriftNs: minDriftNs}); err != nil {
			return r, t0, t0, err
		}
		if err := readJSON(conn, &r, 3*time.Second); err != nil {
			return r, t0, time.Now(), err
		}
		t1 := time.Now()
		if !r.OK {
			return r, t0, t1, fmt.Errorf("%s", r.Error)
		}
		return r, t0, t1, nil
	}
	out := clockSyncOutcome{mode: "native"}
	r, t0, t1, err := call(0, minDrift*int64(time.Second))
	if err != nil {
		return out, err
	}
	rtt := t1.Sub(t0)
	// The guest read its clock right after setting it, around the middle of
	// the round trip on the host's clock.
	skew := r.ClockAfterNs - t0.Add(rtt/2).UnixNano()
	out.stepped = r.ClockStepped != nil && *r.ClockStepped
	if out.stepped && (skew > int64(time.Millisecond) || skew < -int64(time.Millisecond)) {
		// Second pass, forward only by design of the guest's rule: send the
		// host's now plus the one-way delay this connection just showed.
		if r2, u0, u1, err2 := call(time.Now().Add(rtt/2).UnixNano(), 0); err2 == nil {
			rtt = u1.Sub(u0)
			skew = r2.ClockAfterNs - u0.Add(rtt/2).UnixNano()
		}
	}
	out.skewNs, out.rttNs = skew, rtt.Nanoseconds()
	abs := skew
	if abs < 0 {
		abs = -abs
	}
	out.ok = abs <= clockNativeTolerance || !out.stepped && abs < int64(minDrift)*int64(time.Second)
	return out, nil
}

// clockSyncTolerance is how far the guest's after-reading may sit from the
// host's clock and still count as synced. The set and the read are
// milliseconds apart inside one shell; the slack covers whole-second rounding
// on both sides and an exec that waited behind a busy guest.
const clockSyncTolerance = 5 // seconds

// clockSyncScript reads the guest clock, sets it to now when it is minDrift or
// more seconds off (0: always), and reads it again, in one exec so the log
// proves the set took effect.
//
// `date` resolves through PATH, never an absolute path. The script used to
// call /usr/bin/date, which does not exist on Alpine (busybox ships only
// /bin/date). The shell's "not found" went to /dev/null, the reply said
// exit=0, and every Alpine guest resumed with its clock still frozen: on
// 2026-10-05 a Kortix app came back 16h19m behind, and prod logs from
// 10-01 to 10-05 held eight such sandboxes on three hosts, the worst 13 days
// behind. The system dirs are APPENDED to PATH so a guest whose login shell
// leaves them out still finds date, while the guest's own PATH keeps
// precedence. stderr is kept so a refused set says why.
func clockSyncScript(now, minDrift int64) string {
	return fmt.Sprintf(`PATH="$PATH:/usr/sbin:/usr/bin:/sbin:/bin"; B=$(date -u +%%s); D=$((%d - B)); `+
		`if [ "$D" -ge %d ] || [ "$D" -le -%d ]; then date -u -s @%d >/dev/null; fi; `+
		`printf '%%s %%s' "$B" "$(date -u +%%s)"`, now, minDrift, minDrift, now)
}

// parseClockSync reads clockSyncScript's "<before> <after>" stdout.
func parseClockSync(stdout string) (before, after int64, ok bool) {
	f := strings.Fields(stdout)
	if len(f) != 2 {
		return 0, 0, false
	}
	b, berr := strconv.ParseInt(f[0], 10, 64)
	a, aerr := strconv.ParseInt(f[1], 10, 64)
	if berr != nil || aerr != nil {
		return 0, 0, false
	}
	return b, a, true
}

func clockSynced(hostNow, guestAfter int64) bool {
	d := guestAfter - hostNow
	return d >= -clockSyncTolerance && d <= clockSyncTolerance
}

// setGuestMAC stamps the host-allocated unique MAC onto the guest's eth0 on every
// restore. A stateful CLONE keeps the snapshot's baked MAC — shared by EVERY clone
// of the template — so on one host bridge the neighbor/FDB can deliver UNICAST to
// only one of them; the rest get broadcast only and their inbound TCP (:8000)
// stalls (proven: 4/4 shared-MAC clones stall, 4/4 unique-MAC clones healthy).
// Idempotent (skips if already correct → no link bounce) and best-effort: needs
// `ip` in-guest (kortix ships it); slim images get the same via the native
// invm-agent reconfigure_net mac path once re-captured. Runs BEFORE reconfigure_net
// so the IP lands on the new MAC; the link is bounced while the TAP is still
// detached from the bridge, so there is no external blip.
func setGuestMAC(sandboxID, mac string) {
	if mac == "" {
		return
	}
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		log.Printf("[host-agent] %s set-mac dial: %v", sandboxID, err)
		return
	}
	defer conn.Close()
	script := setGuestMACScript(mac)
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: []string{"sh", "-c", guestPathPrefix + script}}); err != nil {
		log.Printf("[host-agent] %s set-mac write: %v", sandboxID, err)
		return
	}
	var r guestResp
	if err := readJSON(conn, &r, 3*time.Second); err != nil {
		log.Printf("[host-agent] %s set-mac read: %v", sandboxID, err)
		return
	}
	log.Printf("[host-agent] %s set-mac want=%s got=%q exit=%d err=%q",
		sandboxID, mac, strings.TrimSpace(r.Stdout), r.ExitCode, r.Error)
}

// guestLinkSettleLoop waits (60 x 25 ms, at most 1.5 s) until the guest's eth0 is
// operationally up and, when the guest has IPv6, holds its link-local address. It
// uses shell builtins (read, case) and only sleep besides, so an image without
// cat or grep is not held to the bound for a missing tool; a missing sleep makes
// it end sooner, never later. $R is a root prefix (empty in a guest) for tests.
// It leaves the number of 25 ms steps it waited in $i.
//
// Each step first reads eth0's carrier file. That read is what makes the link
// settle at once instead of about 1 s later: the kernel's sysfs carrier read
// processes the device's pending link-watch event on the spot (carrier_show ->
// linkwatch_sync_dev, net/core/net-sysfs.c). Without it, a MAC restamp's bounce
// waits out link-watch's one-event-per-second limit: the guest's virtio-net drops
// the carrier on down and raises it on up, and when the down's event has already
// been processed (operstate down), the up's is not urgent any more (the qdisc is
// already active) and is deferred to 1 s after the previous one. Until then
// operstate reads down and the kernel has not added the link-local address.
// Measured on the fleet's guest kernel (6.8.0-88, Dev 2026-12-10): 930-1065 ms
// to operstate up after `ip link set eth0 up` in 11 of 11 bounces, 10-11 ms with
// the read in 6 of 6. On Prod (2026-12-10) the wait was 34-40 steps in 55-95% of
// the restores of the images captured more than about 1 s after their builder's
// last link event, on every host that restored them: a restored guest resumes
// the captured jiffies, so whether the limit's window is still open when the
// clone restamps its MAC is fixed per image.
const guestLinkSettleLoop = `i=0; while [ $i -lt 60 ]; do read -r _ 2>/dev/null <"$R/sys/class/net/eth0/carrier"; ` +
	`s=; read -r s 2>/dev/null <"$R/sys/class/net/eth0/operstate"; ` +
	`case "$s" in up|unknown) d=1; read -r d 2>/dev/null <"$R/proc/sys/net/ipv6/conf/eth0/disable_ipv6"; ` +
	`[ "$d" = 1 ] && break; [ -r "$R/proc/net/if_inet6" ] || break; ll=; ` +
	`while read -r a _ _ _ _ n; do case "$a/$n" in fe80*/eth0) ll=1;; esac; done <"$R/proc/net/if_inet6"; ` +
	`[ -n "$ll" ] && break;; esac; i=$((i+1)); sleep 0.025 2>/dev/null; done`

// waitGuestNetSettled holds a restore, after its IPv4 verify has passed and before
// the sandbox is handed out, until the guest's link has settled (guestLinkSettleLoop).
// The verify can pass as soon as the guest answers on its new address, while the
// kernel creates eth0's IPv6 link-local address only when the link's carrier
// event is processed after a MAC restamp's bounce, which can come later. A
// restored Chromium then saw a new address after the create had answered and
// failed navigations with net::ERR_NETWORK_CHANGED (prod 2026-12-09: 9 of 11
// fresh browsers, the address 30-163 ms after the create; with restoreFastNet the
// bounce is the in-VM agent's, which has no wait of its own). The loop's carrier
// read settles a link that link-watch has deferred (guestLinkSettleLoop), so this
// no longer adds about 1 s to a restore. Best effort and
// bounded: a guest that cannot run it, or never settles, is handed out as before.
func waitGuestNetSettled(sandboxID string) {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		log.Printf("[host-agent] %s net settle dial: %v", sandboxID, err)
		return
	}
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: []string{"sh", "-c", guestPathPrefix + "R=; " + guestLinkSettleLoop + `; echo "$i"`}}); err != nil {
		log.Printf("[host-agent] %s net settle write: %v", sandboxID, err)
		return
	}
	var r guestResp
	if err := readJSON(conn, &r, 3*time.Second); err != nil {
		log.Printf("[host-agent] %s net settle read: %v", sandboxID, err)
		return
	}
	if n := strings.TrimSpace(r.Stdout); n != "0" {
		log.Printf("[host-agent] %s net settle: waited %s x 25 ms for eth0's link (exit=%d err=%q)", sandboxID, n, r.ExitCode, r.Error)
	}
}

// setGuestMACScript is setGuestMAC's in-guest half. The link bounce makes the
// kernel drop eth0's IPv6 link-local address and add a new one (from the new
// MAC) as TENTATIVE: duplicate address detection holds it there for 1-2 s (a
// random delay up to 1 s, one probe, a 1 s wait) and then clears the flag. A
// restore releases the guest's workload about 0.3 s after the bounce (the env
// write after verifyGuestOnIP), so that change landed after it had started.
// Chromium's NetworkChangeNotifier reads a changed flag on a known address as
// an IP address change and fails a navigation that is still resolving or
// connecting with net::ERR_NETWORK_CHANGED: 10 of 90 first navigations of bare
// Dev browsers (Browser Arena, 2026-12-04); its net log showed
// NETWORK_IP_ADDRESSES_CHANGED in 3 of 3 replays of this sequence, none with
// DAD off. DAD has nothing to find here: the MAC, and so the link-local
// address, is host-allocated and unique, and the global IPv6 address is
// already added NODAD (netconf6Apply). With accept_dad 0 the new link-local is
// final the moment the link is up, before anything in the guest starts. The
// kernel skips DAD only when both all/ and eth0/ are below 1; all/ is 0 by
// default and left alone. Paths are under $PT_SETMAC_ROOT (empty in a guest)
// so a test can run it on a fake root.
//
// It then waits (guestLinkSettleLoop, at most 1.5 s) until eth0 is operationally
// up and, when the guest has IPv6, holds its new link-local address. The kernel creates
// that address only when the link's carrier comes up, after `ip link set eth0
// up` has returned, and the host's IPv4 verify could pass before it: prod
// 2026-12-09, the address appeared after the create had returned in 2 of 3
// fresh browsers on one host and 3 of 4 on the EU general hosts, and Chromium
// failed 3 of 6 navigations made in the first 2 s with net::ERR_NETWORK_CHANGED.
// The wait is usually 30-150 ms, it runs before reconfigure_net, and it is
// bounded so a guest whose link never reports up is not held. An org with
// restoreFastNet skips this stamp (the in-VM agent restamps natively, with no
// such wait in agents baked before #4366): waitGuestNetSettled, after the
// verify, covers both paths.
func setGuestMACScript(mac string) string {
	return fmt.Sprintf(`R=${PT_SETMAC_ROOT:-}; cur=$(cat "$R/sys/class/net/eth0/address" 2>/dev/null); `+
		`if [ "$cur" != %q ]; then echo 0 >"$R/proc/sys/net/ipv6/conf/eth0/accept_dad" 2>/dev/null; `+
		`if ip link set eth0 down && ip link set eth0 address %s && ip link set eth0 up; then `+
		guestLinkSettleLoop+`; fi; fi; `+
		`printf '%%s' "$(cat "$R/sys/class/net/eth0/address" 2>/dev/null)"`, mac, mac)
}

// startGuestNetKeepalive launches a low-rate, pure-TX UDP keepalive INSIDE the
// guest, detached so it outlives this exec. It is the fix for the dominant
// Platinum-only spawn stall.
//
// Root cause (verified by host-side packet capture + in-guest rx_bytes sampling):
// Cloud Hypervisor v52's virtio-net device, after a MEMORY-SNAPSHOT RESTORE,
// intermittently fails to inject the RX interrupt. Inbound data then piles up at
// the host TAP while the guest's RX virtqueue sits undrained — every inbound
// transfer (e.g. a git clone of the session repo) FREEZES for ~10s until some
// unrelated event forces a NAPI poll, then often resets ("Connection reset by
// peer"). The capture shows github retransmitting the same segment with
// exponential backoff and ZERO ACKs from the guest; rx_bytes is frozen for the
// whole window. Cold boots were taken to be immune (the device inits clean,
// 12/12 at the time) and got the keepalive only from the 30 s
// ensureNetKeepalives sweep. They now start it the moment the guest answers:
// Kortix's first download after a cold boot gets its headers and then no body
// bytes for 12 s on 3-11% of boots, before the sweep reaches the new guest.
// That this is the same stall is not proven (0 of 159 dev cold boots
// reproduced it), but an earlier start costs nothing. Every
// warm-pool spare is a restore and stalls ~20-30% of clones — which is exactly
// the 70-96s "spawn error" users hit, and why container providers,
// having no virtio-net, never do. A guest-side link/PCI reset only helps briefly
// because the broken state lives in the device model (host side).
//
// Workaround: ping the gateway ~50×/s. It is the inbound ECHO REPLIES (RX) that
// matter — each one is an RX event that gets the device to inject the interrupt
// the stalled flow was missing, so the guest's RX-NAPI fires and drains ALL
// pending RX (including the stuck transfer). A pure-TX keepalive is NOT enough
// (TX-NAPI doesn't poll RX, and UDP-to-a-closed-port only elicits rate-limited
// ICMP-unreachable ≈1 RX/s); echo replies are not rate-limited. Verified to take
// a warm VM from ~25% stalled clones to 0/28. ~50 tiny pkts/s, negligible.
// Best-effort; a failure just leaves the prior (stally) behavior. The durable
// fix is in CH's net-device restore (re-arm RX notification / drop EVENT_IDX);
// this keeps spawns fast until that ships.
func startGuestNetKeepalive(sandboxID string) {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 3*time.Second)
	if err != nil {
		log.Printf("[host-agent] %s net-keepalive dial: %v", sandboxID, err)
		return
	}
	defer conn.Close()
	// Self-contained: resolve the default gateway in-guest, then a python raw-ICMP
	// pinger detached via setsid + </dev/null + & so it survives this connection
	// close (the same mechanism guestSyncClock's channel uses). Raw socket needs
	// root (the invm-agent runs as root). python3 ships in the kortix image; if
	// absent or raw sockets are denied we no-op rather than fail the restore. The
	// Singleton via `flock -n` — NOT pgrep: a pgrep for a marker self-matches this
	// launcher's OWN cmdline (the marker string is in the script), so it always
	// thought a keepalive was already running and never launched (the ka=0-
	// everywhere bug). flock holds /run/pt/ka.lock for the keepalive's whole
	// lifetime; a redundant launch (e.g. the 30s ensurer) fails to acquire it and
	// exits without starting a duplicate. The `# pt-netkeepalive` marker is kept
	// only for ps/verification visibility, no longer load-bearing.
	//
	// The lock is on /run/pt, a tmpfs (guest_guard.go), not /tmp: /tmp is a
	// loop file on the guest's root disk, and the 30 s ensurer's open of it
	// blocked with everything else on that disk under a write storm (prod
	// 2026-11-04 19:06, main2). A running pt-ka is found by its comm with
	// shell builtins first, so a keepalive started under the old /tmp lock is
	// not doubled.
	script := strings.ReplaceAll(guestRunTmpfs, "\n", "; ") +
		`for c in /proc/[0-9]*/comm; do n=; read -r n 2>/dev/null < "$c"; [ "$n" = pt-ka ] && { echo running-ka; exit 0; }; done; ` +
		`GW=$(ip route show default 2>/dev/null | awk '{print $3; exit}'); [ -z "$GW" ] && GW=10.42.0.1; ` +
		// Prefer the static pt-ka binary (baked into templates by
		// template-from-docker.sh) — it has no python3 dependency, which slim
		// images (debian-slim, alpine) don't ship; their stateful forks used
		// to run with NO keepalive. Same flock singleton + setsid escape as
		// the python fallback below; ` + "`# pt-netkeepalive`" + ` marker kept for
		// ps visibility.
		`if [ -x /usr/local/bin/pt-ka ]; then setsid flock -n /run/pt/ka.lock /usr/local/bin/pt-ka "$GW" </dev/null >/dev/null 2>&1 & sleep 0.05; echo started-ka; exit 0; fi; ` +
		`command -v python3 >/dev/null 2>&1 || exit 0; ` +
		`setsid flock -n /run/pt/ka.lock python3 -c "import socket,struct,os,time # pt-netkeepalive
def ck(d):
 s=0
 for i in range(0,len(d)-1,2): s+=(d[i]<<8)+d[i+1]
 if len(d)%2: s+=d[-1]<<8
 s=(s>>16)+(s&0xffff); s+=s>>16; return (~s)&0xffff
try: r=socket.socket(socket.AF_INET,socket.SOCK_RAW,socket.IPPROTO_ICMP)
except Exception: raise SystemExit
r.settimeout(0.01); pid=os.getpid()&0xffff; seq=0; gw='$GW'
while 1:
 seq=(seq+1)&0xffff; h=struct.pack('!BBHHH',8,0,0,pid,seq); c=ck(h+b'pt')
 try: r.sendto(struct.pack('!BBHHH',8,0,c,pid,seq)+b'pt',(gw,0))
 except Exception: pass
 try: r.recvfrom(256)
 except Exception: pass
 time.sleep(0.02)" </dev/null >/dev/null 2>&1 & ` +
		// CRITICAL: the invm-agent's doExec runs us in a new process group and
		// SIGKILLs the whole group when this sh returns. `setsid` moves python to
		// its own session to escape that, but there's a race — if this sh exits
		// before setsid() lands, python dies with the group. Linger 0.5s so setsid
		// always wins, THEN report. (This is why an un-slept launch vanished ~half
		// the time, leaving spares uncovered.)
		`sleep 0.05; echo started`
	if err := writeJSON(conn, guestReq{Op: "exec", Cmd: []string{"sh", "-c", guestPathPrefix + script}}); err != nil {
		log.Printf("[host-agent] %s net-keepalive write: %v", sandboxID, err)
		return
	}
	var r guestResp
	if err := readJSON(conn, &r, 3*time.Second); err != nil {
		log.Printf("[host-agent] %s net-keepalive read: %v", sandboxID, err)
		return
	}
	// Success is silent: this runs on every restore AND every 30s ensurer tick,
	// and flock makes redundant launches harmless no-ops — logging each would
	// spam. Presence is verifiable in-guest (pgrep -f pt-netkeepalive). Only a
	// genuine in-guest error is worth a line.
	if r.ExitCode != 0 || r.Error != "" {
		log.Printf("[host-agent] %s net-keepalive exec exit=%d err=%q out=%q", sandboxID, r.ExitCode, r.Error, strings.TrimSpace(r.Stdout))
	}
}

// ensureNetKeepalives guarantees the virtio-net RX-stall keepalive is running in
// EVERY local guest — not just ones we just restored. It covers spares that were
// restored before the keepalive shipped (still pooled), and re-launches one that
// ever dies. startGuestNetKeepalive is idempotent (in-guest flock singleton), so once
// a VM is covered this is a cheap no-op. Launched per-VM concurrently so one
// slow/frozen guest's vsock can't stall the sweep. Called at boot + every 30s.
func ensureNetKeepalives() {
	vmsMu.Lock()
	ids := make([]string, 0, len(vms))
	for id := range vms {
		// A warm-capture builder (snapshot_warm.go): a keepalive started in it
		// would be in every warm clone's memory image. Each clone starts its own.
		if isWarmBuilder(id) {
			continue
		}
		ids = append(ids, id)
	}
	vmsMu.Unlock()
	for _, id := range ids {
		go startGuestNetKeepalive(id)
	}
}

// warmOneSnapshot sequentially reads a snapshot template's memory image (and
// state/config — tiny) so subsequent UFFD ondemand restores fault from page
// cache instead of disk. Best-effort; a partial read just warms less.
//
// Only the image's DATA extents are read. A guest-RAM image is mostly holes:
// prod node-1 2026-10-15, 12 stopped boxes, 26-41 % of an 8 GiB memory-ranges is
// allocated. Reading a hole never touches the disk, and neither does a later
// UFFD fault on one, so pulling ~5 GiB of zero pages through the page cache
// bought nothing — yet it was the largest phase of every S3-backed resume
// (memory_pagecache_warm p50 2,416 ms, p90 3,670 ms over 290 resumes), and 93 %
// of prod resumes take that path (stopsnap_evict.go drops the local image
// 15 minutes after the stop). Same hole-awareness as warmStopSnapMemoryAsync and
// CH's own prefault. Filesystems without SEEK_HOLE fall back to a full read.
// Returns the bytes read.
func warmOneSnapshot(snapDir string) int64 {
	start := time.Now()
	var bytesRead, logical int64
	for _, name := range []string{"memory-ranges", "state.json"} {
		f, err := os.Open(filepath.Join(snapDir, name))
		if err != nil {
			continue
		}
		if fi, serr := f.Stat(); serr == nil {
			logical += fi.Size()
			if name == "memory-ranges" {
				if n, ok := warmDataExtents(f, fi.Size()); ok {
					bytesRead += n
					f.Close()
					continue
				}
			}
		}
		n, _ := io.Copy(io.Discard, f)
		bytesRead += n
		f.Close()
	}
	if bytesRead > 0 || logical > 0 {
		log.Printf("[host-agent] snapshot page-cache warm %s: %dMB of %dMB (data extents only) in %dms",
			filepath.Base(snapDir), bytesRead/1024/1024, logical/1024/1024, time.Since(start).Milliseconds())
	}
	return bytesRead
}

// warmSnapshotPageCache warms EVERY local snapshot template at boot — after a
// host reboot the page cache is empty and the first fork of each template
// would otherwise pay the cold-read penalty.
func warmSnapshotPageCache() {
	dirs, err := os.ReadDir(filepath.Join(dataRoot, "snapshot-templates"))
	if err != nil {
		return
	}
	for _, d := range dirs {
		if d.IsDir() {
			warmOneSnapshot(filepath.Join(dataRoot, "snapshot-templates", d.Name()))
		}
	}
}

// guestSendRaw opens a vsock connection to invm-agent (via the per-sandbox
// CH unix socket), writes one length-prefixed JSON request, reads the reply.
// guestScrubCap is what an in-VM agent advertises when its scrub_env and
// clear_ssh_keys remove the secret from everywhere it is on the disk: the
// create-time env in /etc/pt-env, and private SSH keys (invm-agent
// snapscrub.go). An older agent filtered only /etc/environment and truncated
// root's authorized_keys, so a "scrubbed" snapshot still carried both into
// every clone (giga, dev 2026-10-16).
const guestScrubCap = "snap.scrub2"

// scrubSupportErr refuses a scrubbed snapshot unless the guest's agent is
// known to scrub completely. Not knowing is a refusal too: the caller asked
// for the secret to be gone, and a snapshot that may hold it is worse than
// none. clear_tmp alone needs no gate; every agent empties /tmp.
func scrubSupportErr(caps []string, capsErr error) error {
	if capsErr != nil {
		return fmt.Errorf("snapshot refused: could not confirm the guest agent removes secrets for scrub_env/clear_ssh_keys: %w", capsErr)
	}
	for _, c := range caps {
		if c == guestScrubCap {
			return nil
		}
	}
	return errors.New("snapshot refused: this sandbox's template was built with an agent whose scrub_env/clear_ssh_keys leave secrets on the disk; build a new template (for example 'pt template build my-template --image <image> --wait') and snapshot a sandbox created from it, or snapshot without those flags")
}

// reconfigureNetBudget bounds how long a restore keeps asking a resumed guest
// for reconfigure_net. One 2 s attempt was the whole budget, and under a burst
// of restores on one host (hundreds of guests resuming at once) a guest agent
// can take longer than that to answer: 17 of 300 swarm restores on Development
// (2026-10-18) failed start on "reconfigure_net: i/o timeout" although the
// guest was fine. reconfigure_net is idempotent (the IP check below re-sends
// it), so a slow answer is retried, not fatal.
var reconfigureNetBudget = 30 * time.Second

// guestSendRawFn is guestSendRaw; tests replace it.
var guestSendRawFn = guestSendRaw

// guestSendRetryN sends an idempotent guest request until one attempt answers
// or the budget is spent; each attempt's timeout doubles from 2 s. It answers
// how many sends it made: copies before the one that answered may still be
// applied after it (restoreCloneFrom's early net settle falls back on them).
func guestSendRetryN(sandboxID string, payload map[string]any, budget time.Duration) (int, error) {
	deadline := time.Now().Add(budget)
	timeout := 2 * time.Second
	for attempt := 1; ; attempt++ {
		left := time.Until(deadline)
		if left <= 0 {
			return attempt - 1, fmt.Errorf("no answer within %s", budget)
		}
		if timeout > left {
			timeout = left
		}
		err := guestSendRawFn(sandboxID, payload, timeout)
		if err == nil {
			if attempt > 1 {
				log.Printf("[host-agent] %s %v answered on attempt %d", sandboxID, payload["op"], attempt)
			}
			return attempt, nil
		}
		if time.Until(deadline) <= 0 {
			return attempt, err
		}
		log.Printf("[host-agent] %s %v attempt %d: %v (retrying)", sandboxID, payload["op"], attempt, err)
		if timeout < 8*time.Second {
			timeout *= 2
		}
	}
}

func guestSendRaw(sandboxID string, payload map[string]any, timeout time.Duration) error {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, timeout)
	if err != nil {
		return err
	}
	defer conn.Close()
	body, _ := json.Marshal(payload)
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, uint32(len(body)))
	conn.SetWriteDeadline(time.Now().Add(timeout))
	if _, err := conn.Write(hdr); err != nil {
		return err
	}
	if _, err := conn.Write(body); err != nil {
		return err
	}
	conn.SetReadDeadline(time.Now().Add(timeout))
	rh := make([]byte, 4)
	if _, err := io.ReadFull(conn, rh); err != nil {
		return err
	}
	n := binary.BigEndian.Uint32(rh)
	if n > 1<<20 {
		return fmt.Errorf("oversized reply %d", n)
	}
	rb := make([]byte, n)
	if _, err := io.ReadFull(conn, rb); err != nil {
		return err
	}
	var r map[string]any
	if err := json.Unmarshal(rb, &r); err != nil {
		return err
	}
	if ok, _ := r["ok"].(bool); !ok {
		errStr, _ := r["error"].(string)
		return fmt.Errorf("guest err: %s", guestText(errStr))
	}
	return nil
}

// templateRestoreWarmBudget bounds the read of a cold template image before a restore
// (restoreCloneFrom): PT_TEMPLATE_RESTORE_WARM_MS, default 3000; 0 turns it off.
func templateRestoreWarmBudget() time.Duration {
	ms := 3000
	// Not envInt: that maps 0 back to the default, and 0 must turn the warm off.
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv("PT_TEMPLATE_RESTORE_WARM_MS"))); err == nil {
		ms = v
	}
	if ms <= 0 {
		return 0
	}
	return time.Duration(ms) * time.Millisecond
}

// warmSkipLabel names what the pre-restore warm did, for the [perf] line: "read" when it read the
// image in, else why it did not ("hot", "memory tight", "disabled", ...).
func warmSkipLabel(read int64, skipped string) string {
	if read > 0 {
		return "read"
	}
	if skipped == "" {
		return "none"
	}
	return strings.ReplaceAll(skipped, " ", "_")
}

// resumeAlreadyRunning: ch-remote's answer when the VM it was asked to resume
// is not paused, which is the state a resume wants.
func resumeAlreadyRunning(out []byte) bool {
	return strings.Contains(string(out), "VM is not Paused") || strings.Contains(string(out), "Running")
}
