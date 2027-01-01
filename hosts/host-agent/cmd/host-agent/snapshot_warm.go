package main

// Warm restores for user snapshots (flags.snapshot_warm_capture, off).
//
// A user snapshot is disk-only (snapshotVM): pause, reflink the rootfs, resume.
// The user's VM is never CH-snapshotted, for the two CH v52 bugs snapshot.go
// describes. A create from it (sandbox.clone) therefore cold-boots that disk:
// prod us-east, guest ready in 164-340 ms and ~525 ms at the client, where a
// restore of a memory image (restoreCloneFrom) takes ~110-150 ms.
//
// With the flag on, after a user snapshot is done, the host builds a memory
// image of the snapshot's DISK in the background, never touching the user's VM:
//
//  1. A hidden builder VM (id warmcap-…) cold-boots a reflink of the snapshot's
//     rootfs through startVMAt, the path the cold create takes, at the
//     snapshot's cpu and at the RAM a create from it will boot with (the
//     snapshot command's copyRamMb when it names one, else the snapshot's own:
//     warmCaptureRam), with all egress denied, on this host's one builder
//     address (warmBuilderIPIdx).
//  2. When its agent first answers (the moment the cold path reports the clone
//     running), its root filesystem is frozen (fs_freeze: no disk request in
//     flight, the dead-disk capture snapshotTemplate's freeze exists for), the
//     VM is paused and CH-snapshotted into snapshots/<sbx>/<snap>/warm.partial/,
//     its rootfs is reflinked beside the image, and the image's all-zero page
//     runs are punched to holes (template_zero_holes.go).
//  3. warm.partial/ is renamed to warm/ (creates may restore it from here, on
//     this host boot), the builder is killed, and the image is fsynced and
//     marked durable (warm/durable: it may be restored after a reboot too).
//
// A capture that fails or is cancelled leaves the snapshot exactly as snapshotVM
// wrote it: everything it makes lives in warm.partial/ and the builder's jail,
// and both go with it.
//
// A create from the snapshot then restores warm/ the way a template fork is
// restored (restoreCloneFrom: a new IP, MAC and TAP, the root fs thawed, the
// CRNG reseeded, a new machine-id and host keys), when warm/ is complete and
// was captured at the cpu, RAM and kernel its cold boot would use. Otherwise,
// or when the warm restore fails, it cold-boots as before. A create that
// arrives while the capture is still running waits for it, at most
// warmRestoreWait, and only once CH has written the image (awaitWarmCapture).
//
// What the restored sandbox sees is what the cold boot gives it: the
// snapshot's disk, booted fresh (no process of the source survives, as
// before), as it stood when its agent first answered. The source's later writes
// never reach it: the builder boots a copy of the snapshot's rootfs, not the
// source's live one.
//
// THE RAM. A warm image restores only at the RAM it was captured at
// (warmImageFits), and a disk copy of a burst RAM sandbox boots at the RAM its
// source asked for, not the burst RAM its guest had and its snapshot records
// (the control plane's diskCopyRam, restoreVM diskRamMb): prod us-east
// 2026-12-24, a 1 GiB ask under a 16 GiB burst, every image would have been
// captured at 16384 MiB and every create from it asks 1024. The control plane
// names that RAM on the snapshot command (copyRamMb), and the builder boots at
// it. The image is the cold boot it stands in for, at the same RAM.
//
// CAPACITY. A builder is not a sandbox: the control plane never reserved its
// cpu or RAM. It is bounded here instead: one at a time per host
// (warmCaptureSlot), at most warmCaptureMaxRamMb of guest RAM, started only when
// MemAvailable covers that RAM plus warmCaptureMemHeadroomMb and the data disk
// is under warmCaptureMaxDiskPct used, and killed within warmCaptureBudget. Its
// RAM is a memfd the guest touches only as it boots.
//
// DISK. An image is a cache: it goes with its snapshot (quiesceWarm, on every
// path that removes a snapshot), and before anything else under disk pressure
// (evictWarmImagesUnderPressure, the first step of reclaimUnderDiskPressure),
// oldest first, until the disk is back under diskPressureTargetPct. A snapshot
// whose image went cold-boots, as without the flag; nothing recaptures it.
//
// THE DISK A RESTORE GETS. An image is a guest's memory, page cache included,
// and the disk that page cache belongs to: the builder's own disk, a copy of the
// snapshot's, reflinked into the image while the builder is frozen (fs_freeze
// writes back every dirty page and the journal, and holds every new write) and
// paused (no vCPU runs, no disk request is in flight). So every page the image
// caches is on that disk as cached, and nothing on the disk is newer than the
// cache. Each restore gets its own reflink of that disk and the image's memory,
// the same pair, so its page cache and its disk agree; no other writer ever
// had either (the source writes only its own live disk, and a clone writes only
// its own reflink). The disk is the snapshot's plus what the builder's boot
// wrote before it first answered, which is what a cold boot of the snapshot
// writes too.
//
// ADDRESS. Every builder boots on the same pool address, the last one in this
// host's window, claimed like a template's baked address (template_ip_claims.go)
// while the flag is on, so allocIP never hands it to a sandbox. A builder takes
// it only when nothing else has it reserved (reserveWarmBuilderIP), and a
// restore only when nothing but a builder does (warmBakedAddressFree). Every
// warm restore wakes holding it until its reconfigure_net; restoreCloneFrom
// keeps the clone's TAP off the bridge until then, and binds only the clone's
// own new pair on it (bindBaked=false), so a clone can never answer for it.
//
// NOT UNDER PT_CH_UID_PER_VM: snapshotVM locks a snapshot dir to its source's
// CH uid, which a builder's or a clone's uid cannot write into or traverse. Such
// a host captures nothing and restores nothing warm.
//
// PER ORG. The control plane decides by the SNAPSHOT's org (its
// snapshotWarmCapture override, else the flag) and says so on each command:
// sandbox.snapshot's warmCapture, sandbox.clone's warmRestore. A command that
// carries its field is followed whatever the flag says; one from a control
// plane that predates the fields follows the flag (warmWanted). Either way a
// capture runs and a warm image is restored only while the builder address is
// claimed (warmCaptureOn): the flag, or the heartbeat's snapshotWarmCaptureAny
// (the flag or any org's override on). An org's snapshot without the setting
// is never captured, and no create of it reads warm/.
//
// ROLLBACK. Flag and every org's override off: no capture starts and no create
// reads warm/ (the next heartbeat; a command already says so). An agent
// without this file ignores warm/ (a cold boot reads only snap-meta.json and
// rootfs.ext4) and removes it with its snapshot.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

const (
	warmDirName       = "warm"
	warmPartialName   = "warm.partial"
	warmMetaName      = "warm-meta.json"
	warmBuilderPrefix = "warmcap-"
	warmMetaVersion   = 1

	// warmCaptureMaxRamMb: a snapshot of a bigger guest is not captured, unless the host raises the cap with
	// PT_SNAPSHOT_WARM_MAX_RAM_MB (warmCaptureMaxRam).
	warmCaptureMaxRamMb = 4096
	// warmCaptureMaxRamCeilMb: the most PT_SNAPSHOT_WARM_MAX_RAM_MB may allow.
	warmCaptureMaxRamCeilMb = 32768
	// warmCaptureMemHeadroomMb: MemAvailable must exceed the builder's RAM by this much.
	warmCaptureMemHeadroomMb = 2048
	// warmCaptureMaxPending: captures waiting for the slot, past which a new one is skipped.
	warmCaptureMaxPending = 8
	// warmCaptureMaxDiskPct: a capture is skipped at or above this much of the
	// data disk used. Where a pressure pass stops evicting caches: a new image
	// on a fuller disk is one the valve would evict next.
	warmCaptureMaxDiskPct = diskPressureTargetPct
)

// Vars for tests.
var (
	// warmQuiesceWait bounds how long a delete waits for a capture it cancelled
	// and for restores still reading the image.
	warmQuiesceWait = 30 * time.Second
	// warmRestoreWait: how long a create waits for a capture whose image is written.
	warmRestoreWait = 250 * time.Millisecond
	// warmCaptureBudget: one capture, from taking the slot to the builder's kill.
	warmCaptureBudget = 120 * time.Second
	// warmBuilderReadyTimeout: the builder's agent must answer within this.
	warmBuilderReadyTimeout = 45 * time.Second
)

// snapshotWarmCapture is the CP's flags.snapshot_warm_capture, as the last
// heartbeat answer carried it. Off until a CP says otherwise, and off from a
// CP that predates the field. What a command without its own warmCapture or
// warmRestore follows (warmWanted).
var snapshotWarmCapture atomic.Bool

// snapshotWarmCaptureAny is the heartbeat's snapshotWarmCaptureAny: the flag,
// or any org's snapshotWarmCapture override on. Off from a CP that predates it.
var snapshotWarmCaptureAny atomic.Bool

// warmCaptureOn: may this host capture or restore a warm image at all? Only
// while the builder address is claimed (noteSnapshotWarmCapture,
// refreshTemplateIPClaims): the flag, or some org's override.
func warmCaptureOn() bool { return snapshotWarmCapture.Load() || snapshotWarmCaptureAny.Load() }

// warmWanted is a command's own answer (the control plane's, by the snapshot's
// org), else the flag: a control plane that predates the field.
func warmWanted(v *bool) bool {
	if v != nil {
		return *v
	}
	return snapshotWarmCapture.Load()
}

// PT_SNAPSHOT_WARM_CAPTURE=1 in host.env starts the agent with it on, for a
// host whose control plane predates the field (a proof before the control
// plane ships it). The first heartbeat answer that carries the field decides
// from then on, as for every other agent.
func init() {
	if envFlagOn("PT_SNAPSHOT_WARM_CAPTURE") {
		snapshotWarmCapture.Store(true)
	}
}

// noteSnapshotWarmCapture applies the heartbeat's fields: flag is
// snapshotWarmCapture, anyOrg snapshotWarmCaptureAny. nil: the CP did not send
// it, and that setting stays as it was.
func noteSnapshotWarmCapture(flag, anyOrg *bool) {
	next := func(v *bool, cur *atomic.Bool) bool {
		if v == nil {
			return cur.Load()
		}
		return *v
	}
	// The claim and the new settings under templateClaimsMu, as one step: a
	// refreshTemplateIPClaims between them would read the old settings and drop
	// the claim it just made.
	templateClaimsMu.Lock()
	defer templateClaimsMu.Unlock()
	if next(flag, &snapshotWarmCapture) || next(anyOrg, &snapshotWarmCaptureAny) {
		// Before the first capture can run: from here allocIP skips the builder's address.
		ipMu.Lock()
		templateIPClaims[warmBuilderIPIdx()] = true
		ipMu.Unlock()
	}
	if flag != nil {
		if old := snapshotWarmCapture.Swap(*flag); old != *flag {
			log.Printf("[host-agent] snapshot warm capture = %v (flags.snapshot_warm_capture; builder address %s)", *flag, encodeIP(warmBuilderIPIdx()))
		}
	}
	if anyOrg != nil {
		if old := snapshotWarmCaptureAny.Swap(*anyOrg); old != *anyOrg {
			log.Printf("[host-agent] snapshot warm capture for some org = %v (snapshotWarmCaptureAny; builder address %s)", *anyOrg, encodeIP(warmBuilderIPIdx()))
		}
	}
}

// isWarmBuilder: id names a warm-capture builder VM, which no control plane knows.
func isWarmBuilder(id string) bool { return strings.HasPrefix(id, warmBuilderPrefix) }

// warmBuilderIPIdx is the pool index every builder on this host boots on: the
// last address of this host's window that allocIP could hand out.
func warmBuilderIPIdx() int {
	n := ipSliceMax
	for n > ipSliceMin && (n&0xff == 0 || n&0xff == 255) {
		n--
	}
	return n
}

// warmBuilderEgress denies the builder every destination: what it boots into
// becomes every warm clone's starting state, and a guest of nobody's has no
// business on the network. A default-deny policy also gives it no IPv6
// (egressRefusesIP6); each clone's reconfigure_net sets its own.
func warmBuilderEgress() *egresspolicy.Wire {
	return &egresspolicy.Wire{V: 2, Mode: "deny", Deny: []string{egresspolicy.AllTraffic}}
}

// warmMeta is warm/warm-meta.json: what the image was captured with.
type warmMeta struct {
	V        int    `json:"v"`
	Cpu      int    `json:"cpu"`
	RamMb    int    `json:"ramMb"`
	Kernel   string `json:"kernel"`
	GuestIP  string `json:"guestIp"`
	GuestMac string `json:"guestMac"`
	// FsFrozen: the builder's root fs was frozen across the capture, so every
	// restore thaws it. A capture is only published frozen.
	FsFrozen bool   `json:"fsFrozen"`
	BuiltAt  string `json:"builtAt"`
	BootMs   int64  `json:"bootMs"`
	// HostBoot is this host's kernel boot id at the capture. The image is
	// published before it is fsynced (the fsync was ~0.5 s on Dev, past the
	// wait a create gives a capture), so it is used only on that same host
	// boot, where the page cache holds whatever has not reached the disk, or
	// once warmDurableName says the fsync completed.
	HostBoot string `json:"hostBoot"`
}

// warmDurableName, in warm/, is written once every file of the image is
// fsynced: the image survives a host crash.
const warmDurableName = "durable"

// hostBootID is the host kernel's boot id (empty when unreadable, and then no
// image counts as same-boot). A var for tests.
var hostBootID = func() func() string {
	var once sync.Once
	var id string
	return func() string {
		once.Do(func() {
			b, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
			id = strings.TrimSpace(string(b))
		})
		return id
	}
}()

// warmImageDurable: the image may be restored on this host boot: captured on
// it, or fsynced since.
func warmImageDurable(warmDir string, m warmMeta) bool {
	if boot := hostBootID(); boot != "" && m.HostBoot == boot {
		return true
	}
	_, err := os.Stat(filepath.Join(warmDir, warmDurableName))
	return err == nil
}

// snapDiskMeta is the part of a snapshot's snap-meta.json a warm capture and a
// warm restore read.
type snapDiskMeta struct {
	DiskOnly bool `json:"diskOnly"`
	Cpu      int  `json:"cpu"`
	RamMb    int  `json:"ramMb"`
}

func readSnapDiskMeta(snapDir string) (snapDiskMeta, error) {
	var m snapDiskMeta
	b, err := os.ReadFile(filepath.Join(snapDir, "snap-meta.json"))
	if err != nil {
		return m, err
	}
	if err := json.Unmarshal(b, &m); err != nil {
		return m, fmt.Errorf("snap-meta.json: %w", err)
	}
	return m, nil
}

// ── in-flight captures, restores reading warm/, and deletes ────────────────

type warmRun struct {
	cancel context.CancelFunc
	done   chan struct{} // the capture is over, its builder stopped and its image synced (or it failed)
	// published is closed when warm/ appears; a create waiting on the capture
	// needs no more than that.
	published   chan struct{}
	publishOnce sync.Once
	// phase: how far the capture got (warmPhase*), for a create deciding
	// whether to wait for it.
	phase atomic.Int32
}

func newWarmRun(cancel context.CancelFunc) *warmRun {
	return &warmRun{cancel: cancel, done: make(chan struct{}), published: make(chan struct{})}
}

const (
	warmPhaseQueued   int32 = iota // waiting for the slot, or booting its builder
	warmPhaseImageOut              // CH wrote the image: only the disk copy, the punch and the publish remain
)

// markWarmPhase records a capture's progress for creates that may wait on it.
func markWarmPhase(snapDir string, phase int32) {
	warmMu.Lock()
	if r := warmRuns[snapDir]; r != nil {
		r.phase.Store(phase)
	}
	warmMu.Unlock()
}

// markWarmPublished wakes the creates waiting on snapDir's capture.
func markWarmPublished(snapDir string) {
	warmMu.Lock()
	r := warmRuns[snapDir]
	warmMu.Unlock()
	if r != nil {
		r.publishOnce.Do(func() { close(r.published) })
	}
}

var (
	warmMu      sync.Mutex
	warmRuns    = map[string]*warmRun{} // snapshot dir -> its capture, queued or running
	warmUsers   = map[string]int{}      // snapshot dir -> warm restores reading its warm/
	warmClosing = map[string]int{}      // dir prefix -> deletes in progress under it
	// warmCaptureSlot: one builder at a time on this host.
	warmCaptureSlot = make(chan struct{}, 1)
)

func warmUnder(prefix, dir string) bool {
	return dir == prefix || strings.HasPrefix(dir, prefix+string(filepath.Separator))
}

// warmClosingLocked: a delete is removing dir or a parent of it. warmMu held.
func warmClosingLocked(dir string) bool {
	for p := range warmClosing {
		if warmUnder(p, dir) {
			return true
		}
	}
	return false
}

// quiesceWarm is what every path that removes snapshot dirs calls first, with
// the dir it is about to remove (one snapshot, or a sandbox's snapshots/<id>).
// It cancels every capture under it, refuses new captures and warm restores
// there, and waits up to warmQuiesceWait for the cancelled captures to clean up
// and for restores still reading a warm image there to have it open. The
// returned func ends the refusal; call it after the removal.
func quiesceWarm(prefix string) (done func()) {
	prefix = filepath.Clean(prefix)
	warmMu.Lock()
	warmClosing[prefix]++
	for dir, r := range warmRuns {
		if warmUnder(prefix, dir) {
			r.cancel()
		}
	}
	warmMu.Unlock()
	var stuck []*warmRun // captures still running at the deadline
	done = func() {
		warmMu.Lock()
		if warmClosing[prefix]--; warmClosing[prefix] <= 0 {
			delete(warmClosing, prefix)
		}
		warmMu.Unlock()
		if len(stuck) == 0 {
			return
		}
		// A capture that outlived the wait may still have been writing while the
		// caller removed the dir (a CH snapshot runs up to 120 s), leaving part of
		// it behind. Remove it again once those captures are over.
		go func() {
			defer guard("snapshot-warm-requiesce")
			for _, r := range stuck {
				select {
				case <-r.done:
				case <-time.After(10 * time.Minute):
				}
			}
			rel, err := filepath.Rel(filepath.Join(dataRoot, "snapshots"), prefix)
			if err == nil && rel != "." && !strings.HasPrefix(rel, "..") {
				source := strings.Split(rel, string(filepath.Separator))[0]
				release := lockSnapshotFiles(source)
				defer release()
			}
			if err := os.RemoveAll(prefix); err != nil {
				log.Printf("[snapshot-warm] %s: second removal after its capture ended: %v", prefix, err)
			}
		}()
	}
	deadline := time.Now().Add(warmQuiesceWait)
	for {
		warmMu.Lock()
		busy := ""
		var running []*warmRun
		for dir, r := range warmRuns {
			if warmUnder(prefix, dir) {
				busy = dir
				running = append(running, r)
			}
		}
		for dir, n := range warmUsers {
			if n > 0 && warmUnder(prefix, dir) {
				busy = dir
			}
		}
		warmMu.Unlock()
		if busy == "" {
			return done
		}
		if time.Now().After(deadline) {
			log.Printf("[snapshot-warm] %s: still busy after %s (%s); removing anyway, and again once its capture ends", prefix, warmQuiesceWait, busy)
			stuck = running
			return done
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// awaitWarmCapture waits up to max for a capture of snapDir, only once CH has
// written its image (warmPhaseImageOut): what is left then is a disk copy, the
// zero-page punch and the publish, ~0.2 s on Dev. A capture still queued or
// booting its builder has ~1-2 s to go, so a create does not wait on it at all
// and cold-boots at once, as it would have without the capture (Dev: a create
// issued right after its snapshot waited the whole 250 ms and still missed).
// running=false when there was no capture.
func awaitWarmCapture(snapDir string, max time.Duration) (waited time.Duration, running bool) {
	warmMu.Lock()
	r := warmRuns[snapDir]
	warmMu.Unlock()
	if r == nil {
		return 0, false
	}
	if r.phase.Load() < warmPhaseImageOut {
		return 0, true
	}
	t0 := time.Now()
	select {
	case <-r.published:
	case <-r.done:
	case <-time.After(max):
	}
	return time.Since(t0), true
}

// ── the capture ────────────────────────────────────────────────────────────

// warmOps is what a capture does to the rest of the host: vars so tests drive
// every step and its failures without a hypervisor.
var warmOps = struct {
	sourceKernel func(sandboxID string) (string, error)
	memAvailable func() int64
	boot         func(id string, cpu, ramMb int, kernel, rootfs string, cid uint32, ipIdx int, egress *egresspolicy.Wire) (string, error)
	ready        func(id string, timeout time.Duration) bool
	freeze       func(id string) (stopQuiesce, error)
	thaw         func(id string) error
	ch           func(apiSock string, timeout time.Duration, args ...string) ([]byte, error)
	reflink      func(what, src, dst string) error
	punch        func(name, dir string)
	stop         func(id string)
}{
	sourceKernel: chSourceKernel,
	memAvailable: memAvailableBytes,
	boot: func(id string, cpu, ramMb int, kernel, rootfs string, cid uint32, ipIdx int, egress *egresspolicy.Wire) (string, error) {
		return startVMAt(id, cpu, ramMb, 0, 0, kernel, rootfs, cid, ipIdx, egress)
	},
	ready:  waitForGuestReady,
	freeze: freezeGuestForStopSnapshot,
	thaw:   thawGuestFS,
	ch:     chRemoteCtx,
	reflink: func(what, src, dst string) error {
		// Background class: nobody waits on a capture. auto, as snapshotVM's own
		// copy of this disk: every data root is XFS reflink=1.
		if out, _, _, err := runReflink(what, true, "cp", "--reflink=auto", src, dst); err != nil {
			return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(out)))
		}
		return nil
	},
	punch: punchTemplateZeroHoles,
	stop:  func(id string) { _ = stopVM(id) },
}

// chSourceKernel is the kernel the running sandbox booted with, from its CH's
// own config: a builder boots the snapshot's disk with the same one.
func chSourceKernel(sandboxID string) (string, error) {
	vmsMu.Lock()
	v, ok := vms[sandboxID]
	vmsMu.Unlock()
	if !ok || v == nil {
		return "", fmt.Errorf("sandbox %s is not running here", sandboxID)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "ch-remote", "--api-socket", v.apiSock, "info").Output()
	if err != nil {
		return "", fmt.Errorf("ch-remote info: %w", err)
	}
	return chInfoKernel(out)
}

// chInfoKernel reads config.payload.kernel out of `ch-remote info`.
func chInfoKernel(out []byte) (string, error) {
	var info struct {
		Config struct {
			Payload struct {
				Kernel string `json:"kernel"`
			} `json:"payload"`
		} `json:"config"`
	}
	if err := json.Unmarshal(out, &info); err != nil {
		return "", fmt.Errorf("ch-remote info: %w", err)
	}
	if info.Config.Payload.Kernel == "" {
		return "", errors.New("ch-remote info names no kernel")
	}
	return info.Config.Payload.Kernel, nil
}

// startWarmCapture starts a capture of a user snapshot that was just taken,
// in the background. A no-op when its command says no (want: its warmCapture,
// the control plane's answer for the snapshot's org; nil from a control plane
// that predates it: the flag), while a delete is removing the snapshot, or
// when one is already queued or running for it. copyRamMb: the RAM a create
// from the snapshot boots at when it is not the snapshot's own (the snapshot
// command's copyRamMb), 0 for the snapshot's.
func startWarmCapture(sandboxID, snapshotID string, copyRamMb int, want *bool) {
	if !warmWanted(want) {
		return
	}
	if !warmCaptureOn() {
		// Asked for before this host heard that any org has it (the next heartbeat).
		log.Printf("[snapshot-warm] %s/%s: not captured, the builder address is not claimed yet (its creates cold-boot)", sandboxID, snapshotID)
		return
	}
	if validateIdentifier("sandboxId", sandboxID) != nil || validateIdentifier("snapshotId", snapshotID) != nil {
		return
	}
	snapDir := filepath.Join(dataRoot, "snapshots", sandboxID, snapshotID)
	warmMu.Lock()
	if warmClosingLocked(snapDir) || warmRuns[snapDir] != nil {
		warmMu.Unlock()
		return
	}
	if len(warmRuns) >= warmCaptureMaxPending {
		warmMu.Unlock()
		log.Printf("[snapshot-warm] %s/%s: not captured, %d captures already pending (its creates cold-boot)", sandboxID, snapshotID, warmCaptureMaxPending)
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	r := newWarmRun(cancel)
	warmRuns[snapDir] = r
	warmMu.Unlock()
	go func() {
		defer guard("snapshot-warm")
		defer func() {
			warmMu.Lock()
			delete(warmRuns, snapDir)
			warmMu.Unlock()
			cancel()
			close(r.done)
		}()
		t0 := time.Now()
		// First, before any wait (the source may stop while the capture waits
		// for the slot), and off the snapshot command's own path.
		kernel, kerr := warmOps.sourceKernel(sandboxID)
		if kerr != nil {
			log.Printf("[snapshot-warm] %s/%s: not captured: source kernel: %v", sandboxID, snapshotID, kerr)
			return
		}
		res, err := runWarmCapture(ctx, snapDir, kernel, copyRamMb, want)
		switch {
		case err != nil:
			log.Printf("[snapshot-warm] %s/%s: not captured (%dms): %v; its creates cold-boot", sandboxID, snapshotID, time.Since(t0).Milliseconds(), err)
		case res != "":
			log.Printf("[perf] snapshot-warm capture %s/%s TOTAL=%dms %s", sandboxID, snapshotID, time.Since(t0).Milliseconds(), res)
		}
	}()
}

// errWarmSkip: the snapshot is not one a capture is for; nothing went wrong.
var errWarmSkip = errors.New("skipped")

// warmCaptureMaxRam is the largest guest a warm builder may boot: warmCaptureMaxRamMb, or the host's
// PT_SNAPSHOT_WARM_MAX_RAM_MB (read per capture, capped at warmCaptureMaxRamCeilMb).
//
// A lone create is often a burst VM: charged 1 vCPU / 1 GiB but restored from an 8 vCPU / 16 GiB image, so
// its snapshot's guest RAM is 16384 MiB and the default cap skips every one of them (prod us-east
// 2026-12-24: 8 of 8 captures "skipped: 16384 MiB of guest RAM", 20 of 20 snapshot creates cold-booted).
// The builder's guest memory is allocated as it is touched, so such a builder may take far less than its
// layout; a host that has measured it can raise the cap. The MemAvailable check below still holds.
func warmCaptureMaxRam() int {
	if v := envInt("PT_SNAPSHOT_WARM_MAX_RAM_MB", warmCaptureMaxRamMb); v < warmCaptureMaxRamCeilMb {
		return v
	}
	return warmCaptureMaxRamCeilMb
}

// warmCaptureRam is the RAM a builder boots at: the RAM a create from the
// snapshot will boot at, which is what warmImageFits holds the image to. That is
// copyRamMb when the control plane named one (a burst RAM source's copies boot
// at its ask), else the snapshot's own RAM, as restoreVM decides it.
func warmCaptureRam(sm snapDiskMeta, copyRamMb int) int {
	if copyRamMb > 0 {
		return copyRamMb
	}
	return sm.RamMb
}

// runWarmCapture waits for the host's capture slot and captures snapDir's warm
// image. want: the snapshot command's warmCapture (startWarmCapture). Returns
// the capture's timing line.
func runWarmCapture(ctx context.Context, snapDir, kernel string, copyRamMb int, want *bool) (string, error) {
	sm, err := readSnapDiskMeta(snapDir)
	if err != nil {
		return "", fmt.Errorf("read snapshot meta: %w", err)
	}
	if !sm.DiskOnly {
		return "", fmt.Errorf("%w: not a disk-only snapshot", errWarmSkip)
	}
	if sm.Cpu <= 0 || sm.RamMb <= 0 {
		return "", fmt.Errorf("%w: snapshot meta has no cpu/RAM (cpu=%d ram=%d)", errWarmSkip, sm.Cpu, sm.RamMb)
	}
	ramMb := warmCaptureRam(sm, copyRamMb)
	if maxMb := warmCaptureMaxRam(); ramMb > maxMb {
		return "", fmt.Errorf("%w: %d MiB of guest RAM, above the %d MiB a builder may take", errWarmSkip, ramMb, maxMb)
	}
	if _, err := os.Stat(filepath.Join(snapDir, warmDirName)); err == nil {
		return "", nil // captured already
	}
	tQueue := time.Now()
	select {
	case warmCaptureSlot <- struct{}{}:
	case <-ctx.Done():
		return "", fmt.Errorf("cancelled while queued: %w", ctx.Err())
	}
	defer func() { <-warmCaptureSlot }()
	queued := time.Since(tQueue)
	// Again with the slot: the flag (for a command without warmCapture) or
	// every org's setting may have gone off, and the builder address's claim
	// with it, while this capture queued.
	if !warmWanted(want) || !warmCaptureOn() {
		return "", fmt.Errorf("%w: warm capture went off while it queued (flags.snapshot_warm_capture, or every org's snapshotWarmCapture)", errWarmSkip)
	}
	if chPerVMEnabled() {
		// snapshotVM locks the snapshot dir to its source's CH uid: a builder
		// running as another uid can neither write the image there nor can a
		// clone's uid traverse to it. Not on such a host, for now.
		return "", fmt.Errorf("%w: PT_CH_UID_PER_VM (the snapshot dir is its source's uid's)", errWarmSkip)
	}
	ctx, cancel := context.WithTimeout(ctx, warmCaptureBudget)
	defer cancel()
	need := int64(ramMb+warmCaptureMemHeadroomMb) << 20
	if avail := warmOps.memAvailable(); avail > 0 && avail < need {
		return "", fmt.Errorf("%w: MemAvailable %d MiB, a builder of %d MiB needs %d", errWarmSkip, avail>>20, ramMb, need>>20)
	}
	// An unreadable disk is not a full one (dataDiskUsedPct's own rule): the
	// valve evicts what a capture adds should the disk fill after all.
	if pct, ok := dataDiskUsedPct(); ok && pct >= warmCaptureMaxDiskPct {
		return "", fmt.Errorf("%w: data disk %d%% used, a capture needs it under %d%%", errWarmSkip, pct, warmCaptureMaxDiskPct)
	}
	res, err := captureWarmImage(ctx, snapDir, sm.Cpu, ramMb, kernel)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("queue=%dms %s", queued.Milliseconds(), res), nil
}

// warmBuilderHolds: the builder address's usedIPs entry is a builder's, taken by
// reserveWarmBuilderIP and given back with it (releaseWarmBuilderIP, or the
// builder's teardown). Guarded by ipMu.
var warmBuilderHolds bool

// reserveWarmBuilderIP takes the builder address for one builder, and refuses
// whenever anything else may hold it: a reservation in usedIPs (a sandbox
// placed there before the claim existed, one whose create or restore has not
// reached vms[] yet, or a VM whose kill did not land) or a stopped sandbox's
// stop-snap claim. A reservation a builder left when the agent restarted under
// it is given back at startup (sweepWarmLeftovers).
func reserveWarmBuilderIP() (int, error) {
	idx := warmBuilderIPIdx()
	ip := encodeIP(idx)
	ipMu.Lock()
	defer ipMu.Unlock()
	if len(stopClaims[idx]) > 0 {
		return 0, fmt.Errorf("the builder address %s is claimed by a stopped sandbox", ip)
	}
	if usedIPs[idx] {
		return 0, fmt.Errorf("the builder address %s is in use", ip)
	}
	usedIPs[idx] = true
	warmBuilderHolds = true
	return idx, nil
}

// releaseWarmBuilderIP ends a builder's hold. give: the address goes back to the
// pool too (a builder that never reached vms[]; a tracked one's teardown frees it).
func releaseWarmBuilderIP(idx int, give bool) {
	ipMu.Lock()
	defer ipMu.Unlock()
	warmBuilderHolds = false
	if give {
		delete(usedIPs, idx)
	}
}

// captureWarmImage is the capture itself, with the slot held. Everything it
// writes goes to warm.partial/, which only a complete capture renames to warm/.
func captureWarmImage(ctx context.Context, snapDir string, cpu, ramMb int, kernel string) (_ string, retErr error) {
	partial := filepath.Join(snapDir, warmPartialName)
	_ = os.RemoveAll(partial)
	// Mkdir, never MkdirAll: a snapshot deleted meanwhile must stay deleted.
	if err := os.Mkdir(partial, 0o755); err != nil {
		return "", fmt.Errorf("make %s: %w", warmPartialName, err)
	}
	published := false
	defer func() {
		if !published {
			_ = os.RemoveAll(partial)
		}
	}()
	idx, err := reserveWarmBuilderIP()
	if err != nil {
		return "", err
	}
	builderID := fmt.Sprintf("%s%08x", warmBuilderPrefix, rand.Uint32())
	// live: the builder is tracked in vms[], and stopVM releases its jail, TAP
	// and address. Before that, the address and any jail are this function's.
	live, stopped := false, false
	defer func() {
		switch {
		case stopped:
		case live:
			// A builder whose CH died is already out of vms[] (releaseDeadVM gave
			// its address back), and stopVM then leaves its jail: removed below.
			warmOps.stop(builderID)
		}
		// startVMAt leaves the caller's address to the caller on failure.
		releaseWarmBuilderIP(idx, !live && !stopped)
		_ = os.RemoveAll(filepath.Join(dataRoot, "vms", builderID))
		noteLiveResizeOptOut(builderID, false)
	}()
	// A memory image never carries live-resize headroom or the free page
	// reporting balloon (snapshotTemplate's fence; freePageReportingArgs).
	noteLiveResizeOptOut(builderID, true)

	t0 := time.Now()
	if _, err := warmOps.boot(builderID, cpu, ramMb, kernel, filepath.Join(snapDir, "rootfs.ext4"), allocBootTestCid(), idx, warmBuilderEgress()); err != nil {
		vmsMu.Lock()
		_, live = vms[builderID]
		vmsMu.Unlock()
		return "", fmt.Errorf("builder boot: %w", err)
	}
	live = true
	// A delete does not wait out the boot: on cancel the builder is stopped (the
	// defer) and the abandoned wait ends at its next dial.
	readyCh := make(chan bool, 1)
	go func() { readyCh <- warmOps.ready(builderID, warmBuilderReadyTimeout) }()
	select {
	case ok := <-readyCh:
		if !ok {
			return "", fmt.Errorf("builder's guest did not answer within %s", warmBuilderReadyTimeout)
		}
	case <-ctx.Done():
		return "", fmt.Errorf("cancelled while the builder booted: %w", ctx.Err())
	}
	bootMs := time.Since(t0).Milliseconds()
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("cancelled after boot: %w", err)
	}
	vmsMu.Lock()
	v := vms[builderID]
	vmsMu.Unlock()
	if v == nil {
		return "", errors.New("builder vanished after boot")
	}

	// Freeze, then pause: CH v52 drops a disk request in flight at the snapshot,
	// and every restore of such an image has a dead disk (snapshotTemplate). A
	// template captures unfrozen when its guest refuses; a warm image is not
	// captured at all then: the cold boot it would replace has no such risk.
	tFreeze := time.Now()
	if q, qerr := warmOps.freeze(builderID); q != stopQuiesceFrozen {
		if q == stopQuiesceRefused {
			_ = warmOps.thaw(builderID)
		}
		return "", fmt.Errorf("builder fs freeze %s: %v", q, qerr)
	}
	if out, err := warmOps.ch(v.apiSock, 30*time.Second, "pause"); err != nil {
		return "", fmt.Errorf("builder pause: %w: %s", err, strings.TrimSpace(string(out)))
	}
	msFreeze := time.Since(tFreeze).Milliseconds()
	// The builder's CH writes the image: under PT_CH_UID_PER_VM only it reaches
	// the dir while it is written (snapshotTemplate does the same).
	chPerVMLockNewSnapshotDir(partial)
	chownForRunningCH(v.apiSock, partial)
	tSnap := time.Now()
	if out, err := warmOps.ch(v.apiSock, 120*time.Second, "snapshot", "file://"+partial); err != nil {
		return "", fmt.Errorf("builder snapshot: %w: %s", err, strings.TrimSpace(string(out)))
	}
	msSnap := time.Since(tSnap).Milliseconds()
	// From here a create may wait for the capture (awaitWarmCapture).
	markWarmPhase(snapDir, warmPhaseImageOut)
	// Each restore decides its own root disk mode (root_disk_direct.go).
	if err := bufferRootDiskInSnapshot(filepath.Join(partial, "config.json")); err != nil {
		log.Printf("[snapshot-warm] %s: config root disk mode: %v", snapDir, err)
	}
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("cancelled after the snapshot: %w", err)
	}
	// The disk the image belongs to, taken while the guest is paused and frozen.
	tCopy := time.Now()
	if err := warmOps.reflink("warm-capture "+builderID, filepath.Join(v.jailDir, "rootfs.ext4"), filepath.Join(partial, "rootfs.ext4")); err != nil {
		return "", fmt.Errorf("builder rootfs copy: %w", err)
	}
	msCopy := time.Since(tCopy).Milliseconds()
	meta := warmMeta{
		V: warmMetaVersion, Cpu: cpu, RamMb: ramMb, Kernel: kernel,
		GuestIP: v.ip, GuestMac: v.mac, FsFrozen: true,
		BuiltAt: time.Now().UTC().Format(time.RFC3339), BootMs: bootMs, HostBoot: hostBootID(),
	}
	// The builder stays paused until the image is published (nothing in the
	// image reads it, and it never runs again), so a create waiting on this
	// capture does not wait for its kill too. It is stopped right after, and in
	// every failure by the defer, before the slot goes to the next capture.
	tPunch := time.Now()
	warmOps.punch("warm "+filepath.Base(snapDir), partial)
	msPunch := time.Since(tPunch).Milliseconds()
	mb, _ := json.Marshal(meta)
	if err := os.WriteFile(filepath.Join(partial, warmMetaName), mb, 0o644); err != nil {
		return "", fmt.Errorf("write %s: %w", warmMetaName, err)
	}
	if err := ctx.Err(); err != nil {
		return "", fmt.Errorf("cancelled before publishing: %w", err)
	}
	warmDir := filepath.Join(snapDir, warmDirName)
	if err := os.Rename(partial, warmDir); err != nil {
		return "", fmt.Errorf("publish: %w", err)
	}
	published = true
	markWarmPublished(snapDir)
	tStop := time.Now()
	warmOps.stop(builderID)
	stopped = true
	releaseWarmBuilderIP(idx, false) // its teardown gave the address back
	msStop := time.Since(tStop).Milliseconds()
	// Durable after visible, not before: until the durable mark exists, only a
	// create on this host boot uses the image (warmImageDurable), and a crash
	// that loses its unwritten pages reboots the host, which retires it.
	tSync := time.Now()
	syncErr := error(nil)
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs.ext4", warmMetaName, ""} {
		if err := fsyncPath(filepath.Join(warmDir, f)); err != nil {
			syncErr = fmt.Errorf("fsync %s: %w", f, err)
			break
		}
	}
	if syncErr == nil {
		syncErr = os.WriteFile(filepath.Join(warmDir, warmDurableName), nil, 0o644)
	}
	if syncErr == nil {
		syncErr = fsyncPath(warmDir)
	}
	_ = fsyncPath(snapDir)
	msSync := time.Since(tSync).Milliseconds()
	if syncErr != nil {
		log.Printf("[snapshot-warm] %s: image not marked durable (%v): used until this host reboots", snapDir, syncErr)
	}
	// The first restore faults its memory from the page cache, not the disk.
	go warmOneSnapshot(warmDir)
	var memMiB int64
	if fi, err := os.Stat(filepath.Join(warmDir, "memory-ranges")); err == nil {
		if st, ok := fi.Sys().(*syscall.Stat_t); ok {
			memMiB = st.Blocks * 512 >> 20
		}
	}
	return fmt.Sprintf("boot=%dms freeze+pause=%dms snap=%dms rootfs=%dms punch=%dms fsync=%dms stop=%dms mem=%dMiB cpu=%d ram=%dMiB",
		bootMs, msFreeze, msSnap, msCopy, msPunch, msSync, msStop, memMiB, cpu, ramMb), nil
}

// ── the restore ────────────────────────────────────────────────────────────

// warmImageFits says why a warm image cannot stand in for the cold boot a
// create from its snapshot would get, or "" when it can. wantRamMb is the RAM
// the create names (sandbox.clone ramMb), 0 for the snapshot's own; kernel is
// the kernel its cold boot would use; srso: its cold boot would ask for the
// guest SRSO mode (guest_srso.go), which a builder never boots with.
func warmImageFits(m warmMeta, sm snapDiskMeta, wantRamMb int, kernel string, srso bool) string {
	ram := sm.RamMb
	if wantRamMb > 0 {
		ram = wantRamMb
	}
	switch {
	case m.V != warmMetaVersion:
		return fmt.Sprintf("warm image version %d, this agent reads %d", m.V, warmMetaVersion)
	case !m.FsFrozen:
		return "warm image captured unfrozen"
	case m.Cpu != sm.Cpu:
		return fmt.Sprintf("warm image has %d vCPU, the cold boot %d", m.Cpu, sm.Cpu)
	case m.RamMb != ram:
		return fmt.Sprintf("warm image has %d MiB, the create asks %d", m.RamMb, ram)
	case kernel != "" && m.Kernel != kernel:
		return fmt.Sprintf("warm image booted %s, the cold boot would boot %s", m.Kernel, kernel)
	case srso:
		return "the create's cold boot asks for the guest SRSO mode"
	}
	return ""
}

// warmBakedAddressFree: no VM and no stopped sandbox but a builder holds the
// address a warm image wakes up with.
func warmBakedAddressFree(bakedIP string) bool {
	idx, ok := ipIndexOf(bakedIP)
	if !ok {
		return false
	}
	vmsMu.Lock()
	for id, v := range vms {
		if v != nil && v.ip == bakedIP && !isWarmBuilder(id) {
			vmsMu.Unlock()
			return false
		}
	}
	vmsMu.Unlock()
	ipMu.Lock()
	defer ipMu.Unlock()
	if usedIPs[idx] && !(warmBuilderHolds && idx == warmBuilderIPIdx()) {
		return false // reserved by a VM not in vms[] yet, or one whose kill did not land
	}
	return len(stopClaims[idx]) == 0
}

func ipIndexOf(ip string) (int, bool) {
	var hi, lo int
	if n, _ := fmt.Sscanf(ip, "10.42.%d.%d", &hi, &lo); n != 2 || hi < 0 || hi > 255 || lo < 0 || lo > 255 {
		return 0, false
	}
	return hi<<8 | lo, true
}

// warmRestoreFn is the restore a fitting warm image gets (a test seam).
var warmRestoreFn = restoreCloneFrom

// warmBeforeHold runs in warmSnapshotClone after its unlocked reads of the
// image and before it takes warmMu for its hold (a test seam: an eviction in
// that window).
var warmBeforeHold = func(string) {}

// guestSRSOAsked: the control plane asked for this sandbox's cold boot to use
// the guest SRSO mode.
func guestSRSOAsked(id string) bool {
	guestSRSOMu.Lock()
	defer guestSRSOMu.Unlock()
	return guestSRSOWanted[id]
}

// warmSnapshotClone starts childID from the warm image of sourceID's snapshot
// when it has one that fits (sandbox.clone, a disk copy). want: the command's
// warmRestore, the control plane's answer for the snapshot's org (nil from one
// that predates it: the flag). used=false: nothing was started and why says
// why (empty when the command or the flag says no); the caller cold-boots.
// used=true with err: the warm restore failed and cleaned up after itself; the
// caller cold-boots.
func warmSnapshotClone(childID, sourceID, snapshotID, kernel string, wantRamMb int, egress *egresspolicy.Wire, want *bool) (ip string, used bool, why string, err error) {
	release := holdSnapshotRead(sourceID)
	defer release()
	return warmSnapshotCloneWithSnapshotHeld(childID, sourceID, snapshotID, kernel, wantRamMb, egress, want)
}

func warmSnapshotCloneWithSnapshotHeld(childID, sourceID, snapshotID, kernel string, wantRamMb int, egress *egresspolicy.Wire, want *bool) (ip string, used bool, why string, err error) {
	if !warmWanted(want) {
		return "", false, "", nil
	}
	if !warmCaptureOn() {
		// A restore wakes holding the builder address, which only its claim keeps from a new sandbox.
		return "", false, "the builder address is not claimed yet (no org's snapshots are captured here)", nil
	}
	if validateIdentifier("sourceSandboxId", sourceID) != nil || validateIdentifier("snapshotId", snapshotID) != nil {
		return "", false, "invalid snapshot path", nil
	}
	if chPerVMEnabled() {
		return "", false, "PT_CH_UID_PER_VM: no warm images on this host", nil
	}
	t0 := time.Now()
	snapDir := filepath.Join(dataRoot, "snapshots", sourceID, snapshotID)
	sm, err := readSnapDiskMeta(snapDir)
	if err != nil || !sm.DiskOnly {
		return "", false, "not a disk-only snapshot", nil
	}
	waited, running := awaitWarmCapture(snapDir, warmRestoreWait)
	warmDir := filepath.Join(snapDir, warmDirName)
	mb, err := os.ReadFile(filepath.Join(warmDir, warmMetaName))
	if err != nil {
		switch {
		case running && waited == 0:
			return "", false, "capture still booting its builder (not waited for)", nil
		case running:
			return "", false, fmt.Sprintf("capture still running after %dms", waited.Milliseconds()), nil
		}
		return "", false, "no warm image", nil
	}
	var m warmMeta
	if err := json.Unmarshal(mb, &m); err != nil {
		return "", false, "unreadable " + warmMetaName, nil
	}
	if reason := warmImageFits(m, sm, wantRamMb, kernel, guestSRSOAsked(childID)); reason != "" {
		return "", false, reason, nil
	}
	if !warmImageDurable(warmDir, m) {
		return "", false, "warm image from an earlier host boot, never marked durable", nil
	}
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs.ext4"} {
		if _, err := os.Stat(filepath.Join(warmDir, f)); err != nil {
			return "", false, "warm image missing " + f, nil
		}
	}
	if !warmBakedAddressFree(m.GuestIP) {
		return "", false, fmt.Sprintf("its baked address %s is held", m.GuestIP), nil
	}
	warmBeforeHold(snapDir)
	warmMu.Lock()
	if warmClosingLocked(snapDir) {
		warmMu.Unlock()
		return "", false, "the snapshot is being deleted", nil
	}
	// Under warmMu, where an eviction unpublishes an image (unpublishWarmImage):
	// still published here, it stays until this restore lets go of it. An
	// eviction between the reads above and here is a miss, not a restore of a
	// half-removed image.
	if _, err := os.Stat(filepath.Join(warmDir, warmMetaName)); err != nil {
		warmMu.Unlock()
		return "", false, "warm image evicted", nil
	}
	warmUsers[snapDir]++
	warmMu.Unlock()
	defer func() {
		warmMu.Lock()
		if warmUsers[snapDir]--; warmUsers[snapDir] <= 0 {
			delete(warmUsers, snapDir)
		}
		warmMu.Unlock()
	}()
	ip, err = warmRestoreFn(childID, cloneImage{
		snapDir: warmDir, rootfs: filepath.Join(warmDir, "rootfs.ext4"),
		bakedMac: m.GuestMac, bakedIP: m.GuestIP,
		// The builder address is every warm image's: a clone never answers for it.
		bindBaked: false,
		thawFS:    m.FsFrozen,
	}, m.Cpu, m.RamMb, nil, egress)
	if err != nil {
		return "", true, "", err
	}
	log.Printf("[perf] %s snapshot-warm restore from %s/%s TOTAL=%dms waited=%dms (cpu=%d ram=%dMiB)",
		childID, sourceID, snapshotID, time.Since(t0).Milliseconds(), waited.Milliseconds(), m.Cpu, m.RamMb)
	return ip, true, "", nil
}

// ── disk pressure ──────────────────────────────────────────────────────────

// evictWarmImagesUnderPressure is a step of the disk-pressure valve
// (reclaimUnderDiskPressure), after the steps that free only garbage and before
// scratch disks and the caches every sandbox reads: it removes warm images,
// oldest first, until the data disk is under diskPressureTargetPct. An image is
// a cache of a cold boot, cheap to lose: its snapshot cold-boots from then on,
// as without the flag. An image a capture is still finishing or a restore is
// reading is left for the next pass. Flag on or off: images captured while it
// was on stay until their snapshot goes or this evicts them.
//
// It may evict more than the target needs: a removed image's blocks come back
// only once nothing holds them (a warm clone's CH can keep memory-ranges open
// for its on-demand faults), so the disk can read over the mark after enough
// is already gone. For a cache that is a slower create, never lost data.
func evictWarmImagesUnderPressure() int {
	images, _ := filepath.Glob(filepath.Join(dataRoot, "snapshots", "*", "*", warmDirName))
	if len(images) == 0 {
		return 0
	}
	type image struct {
		snapDir string
		at      time.Time
	}
	list := make([]image, 0, len(images))
	for _, d := range images {
		if fi, err := os.Stat(d); err == nil && fi.IsDir() {
			list = append(list, image{filepath.Dir(d), fi.ModTime()})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].at.Before(list[j].at) })
	before, _ := dataDiskUsedPct()
	n := 0
	for _, im := range list {
		// An unreadable disk is not a full one: nothing more goes.
		if pct, ok := dataDiskUsedPct(); !ok || pct < diskPressureTargetPct {
			break
		}
		if unpublishWarmImage(im.snapDir) {
			n++
		}
	}
	if n > 0 {
		after, _ := dataDiskUsedPct()
		log.Printf("[snapshot-warm] disk pressure: evicted %d of %d warm image(s), oldest first (data disk %d%% -> %d%%); their snapshots cold-boot",
			n, len(list), before, after)
	}
	return n
}

// unpublishWarmImage takes snapDir's warm image from every later create and
// removes it, unless a capture of the snapshot is still running or a restore
// holds it (false: left as it is). The rename happens under warmMu, where a
// restore takes its hold (warmSnapshotClone), so no restore starts on an image
// that is going; only that rename runs under the lock, the removal after it. It renames to warm.partial/, the name no restore reads and
// every sweep removes (captureWarmImage, sweepWarmLeftovers), so a removal cut
// short leaves nothing a create could use.
func unpublishWarmImage(snapDir string) bool {
	partial := filepath.Join(snapDir, warmPartialName)
	var err error
	for try := 0; try < 2; try++ {
		warmMu.Lock()
		if warmRuns[snapDir] != nil || warmUsers[snapDir] > 0 || warmClosingLocked(snapDir) {
			warmMu.Unlock()
			return false
		}
		err = os.Rename(filepath.Join(snapDir, warmDirName), partial)
		warmMu.Unlock()
		if err == nil || try > 0 {
			break
		}
		// A warm.partial/ an agent restart cut short (no capture runs here: the
		// check above) is in the way: removed outside the lock, then once more.
		_ = os.RemoveAll(partial)
	}
	if err != nil {
		log.Printf("[snapshot-warm] %s: evict: %v", snapDir, err)
		return false
	}
	if err := os.RemoveAll(partial); err != nil {
		log.Printf("[snapshot-warm] %s: evicted image not fully removed (the startup sweep finishes it): %v", snapDir, err)
	}
	return true
}

// ── leftovers ──────────────────────────────────────────────────────────────

// sweepWarmLeftovers removes, at startup before any capture can run, what a
// capture cut short by an agent restart left (builder jails, whose CH the
// sweepOrphanCH before this killed, no control plane knowing them, and
// warm.partial/ dirs), and every warm image a host reboot retired: one of an
// earlier host boot never marked durable (warmImageDurable), which no create
// would use and no capture would replace. A builder that was running gives the
// builder address back, unless a VM holds it or one still awaits re-adoption.
func sweepWarmLeftovers() {
	jails, _ := filepath.Glob(filepath.Join(dataRoot, "vms", warmBuilderPrefix+"*"))
	partials, _ := filepath.Glob(filepath.Join(dataRoot, "snapshots", "*", "*", warmPartialName))
	stale := []string{}
	images, _ := filepath.Glob(filepath.Join(dataRoot, "snapshots", "*", "*", warmDirName))
	for _, d := range images {
		var m warmMeta
		b, err := os.ReadFile(filepath.Join(d, warmMetaName))
		if err == nil && json.Unmarshal(b, &m) == nil && warmImageDurable(d, m) {
			continue
		}
		stale = append(stale, d)
	}
	n, builders := 0, 0
	for _, p := range append(append(jails, partials...), stale...) {
		vmsMu.Lock()
		_, tracked := vms[filepath.Base(p)]
		vmsMu.Unlock()
		if tracked || vmEnding(filepath.Base(p)) {
			continue
		}
		if err := os.RemoveAll(p); err != nil {
			log.Printf("[snapshot-warm] leftover %s: %v", p, err)
			continue
		}
		n++
		if strings.HasPrefix(filepath.Base(p), warmBuilderPrefix) {
			builders++
		}
	}
	if n > 0 {
		log.Printf("[snapshot-warm] removed %d leftover(s): %d builder jail(s), %d partial and %d retired image(s)",
			n, builders, len(partials), len(stale))
	}
	if builders == 0 {
		return
	}
	idx := warmBuilderIPIdx()
	ip := encodeIP(idx)
	vmsMu.Lock()
	held := len(endingVMs) > 0
	for _, v := range vms {
		held = held || (v != nil && v.ip == ip)
	}
	vmsMu.Unlock()
	if held || len(pendingIDs()) > 0 {
		log.Printf("[snapshot-warm] builder address %s kept reserved (a VM holds it, awaits re-adoption or is ending): captures wait for the next start", ip)
		return
	}
	releaseIP(idx)
}
