package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// A burst RAM sandbox's snapshot records the guest's burst RAM (16384 MiB for
// a 1 GiB ask on prod us-east), but every create from it boots at the ask
// (the control plane's diskCopyRam). The image must be captured at the ask, or
// warmImageFits refuses every create from it.
func TestWarmCaptureBootsAtTheRAMItsCopiesBootAt(t *testing.T) {
	r := newWarmRig(t) // the rig's builder boots only at cpu 1, 512 MiB
	r.write(filepath.Join(r.snapDir, "snap-meta.json"), `{"diskOnly":true,"cpu":1,"ramMb":16384}`)
	startWarmCapture(r.src, r.snap, 512, nil)
	warm := filepath.Join(r.snapDir, warmDirName)
	deadline := time.Now().Add(5 * time.Second)
	for !exists(filepath.Join(warm, warmDurableName)) {
		if time.Now().After(deadline) {
			t.Fatalf("no image captured at the copy's RAM (steps %q)", r.steps())
		}
		time.Sleep(5 * time.Millisecond)
	}
	var m warmMeta
	b, _ := os.ReadFile(filepath.Join(warm, warmMetaName))
	if err := json.Unmarshal(b, &m); err != nil || m.RamMb != 512 || m.Cpu != 1 {
		t.Fatalf("warm meta %+v (%v): want the copy's 512 MiB at the snapshot's 1 vCPU", m, err)
	}
	restored := 0
	warmRestoreFn = func(_ string, _ cloneImage, cpu, ramMb int, _ map[string]string, _ *egresspolicy.Wire) (string, error) {
		if cpu != 1 || ramMb != 512 {
			return "", fmt.Errorf("restored at cpu=%d ram=%d", cpu, ramMb)
		}
		restored++
		return "10.42.5.5", nil
	}
	// The create from the snapshot names the ask (sandbox.clone ramMb): warm.
	if _, used, why, err := warmSnapshotClone("sbx_C1", r.src, r.snap, "/k/vmlinux", 512, nil, nil); !used || err != nil {
		t.Fatalf("a create at the copy's RAM: used=%v why=%q err=%v", used, why, err)
	}
	// One that boots at the snapshot's own RAM (an agent-less host, no ramMb): cold.
	if _, used, why, _ := warmSnapshotClone("sbx_C2", r.src, r.snap, "/k/vmlinux", 0, nil, nil); used || !strings.Contains(why, "16384") {
		t.Fatalf("a create at the snapshot's RAM: used=%v why=%q", used, why)
	}
	if restored != 1 {
		t.Fatalf("%d warm restores, want 1", restored)
	}
}

func TestWarmCaptureRam(t *testing.T) {
	sm := snapDiskMeta{DiskOnly: true, Cpu: 1, RamMb: 16384}
	for _, c := range []struct{ copy, want int }{{0, 16384}, {1024, 1024}, {-1, 16384}} {
		if got := warmCaptureRam(sm, c.copy); got != c.want {
			t.Errorf("copyRamMb %d: %d, want %d", c.copy, got, c.want)
		}
	}
	// The RAM cap and MemAvailable gate the builder's own RAM, not the snapshot's.
	r := newWarmRig(t)
	r.write(filepath.Join(r.snapDir, "snap-meta.json"), `{"diskOnly":true,"cpu":1,"ramMb":16384}`)
	warmOps.memAvailable = func() int64 { return 3 << 30 } // above 512 MiB + 2 GiB headroom, far under 16 GiB
	if _, err := runWarmCapture(t.Context(), r.snapDir, "/k/vmlinux", 512, nil); err != nil {
		t.Fatalf("a 512 MiB builder of a 16 GiB snapshot: %v", err)
	}
}

func setDiskUsed(t *testing.T, f func() (int, bool)) {
	t.Helper()
	old := dataDiskUsage
	dataDiskUsage = f
	t.Cleanup(func() { dataDiskUsage = old })
}

func TestWarmCaptureSkipsUnderDiskPressure(t *testing.T) {
	r := newWarmRig(t)
	setDiskUsed(t, func() (int, bool) { return warmCaptureMaxDiskPct, true })
	if _, err := r.capture(); !errors.Is(err, errWarmSkip) || !strings.Contains(err.Error(), "data disk") {
		t.Fatalf("a capture at %d%% disk: %v", warmCaptureMaxDiskPct, err)
	}
	if r.steps() != "" {
		t.Fatalf("a capture skipped for disk booted: %s", r.steps())
	}
	// An unreadable disk is not a full one.
	setDiskUsed(t, func() (int, bool) { return 0, false })
	if _, err := r.capture(); err != nil {
		t.Fatalf("a capture with the disk unreadable: %v", err)
	}
	_ = os.RemoveAll(filepath.Join(r.snapDir, warmDirName))
	setDiskUsed(t, func() (int, bool) { return warmCaptureMaxDiskPct - 1, true })
	if _, err := r.capture(); err != nil {
		t.Fatalf("a capture under the mark: %v", err)
	}
}

// warmImageAt lays out a published image of snapshot `snap` of `src`, its dir
// dated `at`.
func warmImageAt(t *testing.T, src, snap string, at time.Time) string {
	t.Helper()
	snapDir := filepath.Join(dataRoot, "snapshots", src, snap)
	warm := filepath.Join(snapDir, warmDirName)
	if err := os.MkdirAll(warm, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"snap-meta.json", "rootfs.ext4"} {
		if err := os.WriteFile(filepath.Join(snapDir, f), []byte("snapshot"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs.ext4", warmMetaName, warmDurableName} {
		if err := os.WriteFile(filepath.Join(warm, f), []byte("image"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chtimes(warm, at, at); err != nil {
		t.Fatal(err)
	}
	return snapDir
}

func TestWarmImagesGoOldestFirstUnderDiskPressureAndOnlyAsFarAsNeeded(t *testing.T) {
	newWarmRig(t)
	now := time.Now()
	oldest := warmImageAt(t, "sbx_A", "snap_1", now.Add(-3*time.Hour))
	reading := warmImageAt(t, "sbx_A", "snap_2", now.Add(-2*time.Hour)) // a restore holds it
	capturing := warmImageAt(t, "sbx_B", "snap_3", now.Add(-90*time.Minute))
	middle := warmImageAt(t, "sbx_B", "snap_4", now.Add(-time.Hour))
	newest := warmImageAt(t, "sbx_C", "snap_5", now)
	warmMu.Lock()
	warmUsers[reading] = 1
	warmRuns[capturing] = newWarmRun(func() {})
	warmMu.Unlock()
	t.Cleanup(func() {
		warmMu.Lock()
		delete(warmUsers, reading)
		delete(warmRuns, capturing)
		warmMu.Unlock()
	})
	gone := func() int {
		n := 0
		for _, d := range []string{oldest, reading, capturing, middle, newest} {
			if !exists(filepath.Join(d, warmDirName)) {
				n++
			}
		}
		return n
	}
	// 86% used, each image 4 points: two of the three evictable ones bring it under 80.
	setDiskUsed(t, func() (int, bool) { return 86 - 4*gone(), true })
	if n := evictWarmImagesUnderPressure(); n != 2 {
		t.Fatalf("evicted %d images, want 2", n)
	}
	for d, want := range map[string]bool{oldest: false, reading: true, capturing: true, middle: false, newest: true} {
		if got := exists(filepath.Join(d, warmDirName)); got != want {
			t.Errorf("%s: image kept=%v, want %v", d, got, want)
		}
		if exists(filepath.Join(d, warmPartialName)) {
			t.Errorf("%s: an eviction left warm.partial/", d)
		}
		// The snapshot itself is never touched.
		for _, f := range []string{"snap-meta.json", "rootfs.ext4"} {
			if !exists(filepath.Join(d, f)) {
				t.Errorf("%s: the eviction removed the snapshot's %s", d, f)
			}
		}
	}
	// Under the target: nothing more goes.
	setDiskUsed(t, func() (int, bool) { return diskPressureTargetPct - 1, true })
	if n := evictWarmImagesUnderPressure(); n != 0 || !exists(filepath.Join(newest, warmDirName)) {
		t.Fatalf("evicted %d under the target", n)
	}
	// An unreadable disk: nothing goes.
	setDiskUsed(t, func() (int, bool) { return 0, false })
	if n := evictWarmImagesUnderPressure(); n != 0 {
		t.Fatalf("evicted %d with the disk unreadable", n)
	}
}

// An eviction unpublishes under warmMu, where a restore takes its hold: a
// restore either holds the image (and it stays) or finds it gone (and
// cold-boots), never a half-removed one.
func TestAnEvictedWarmImageIsNeverRestored(t *testing.T) {
	r := newWarmRig(t)
	r.publishWarm(warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux", FsFrozen: true,
		GuestIP: encodeIP(warmBuilderIPIdx()), GuestMac: guestMAC(warmBuilderIPIdx())})
	held := make(chan struct{})
	release := make(chan struct{})
	warmRestoreFn = func(string, cloneImage, int, int, map[string]string, *egresspolicy.Wire) (string, error) {
		close(held)
		<-release
		return "10.42.6.6", nil
	}
	done := make(chan error, 1)
	go func() {
		_, used, why, err := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 512, nil, nil)
		if !used || err != nil {
			err = fmt.Errorf("used=%v why=%q err=%v", used, why, err)
		}
		done <- err
	}()
	<-held
	if unpublishWarmImage(r.snapDir) {
		t.Fatal("an image a restore holds was evicted")
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if !unpublishWarmImage(r.snapDir) {
		t.Fatal("an idle image was not evicted")
	}
	warmRestoreFn = func(string, cloneImage, int, int, map[string]string, *egresspolicy.Wire) (string, error) {
		t.Fatal("an evicted image was restored")
		return "", nil
	}
	if _, used, why, _ := warmSnapshotClone("sbx_C2", r.src, r.snap, "/k/vmlinux", 512, nil, nil); used || why != "no warm image" {
		t.Fatalf("after the eviction: used=%v why=%q", used, why)
	}
	// An eviction between a restore's unlocked reads of the image and its hold:
	// a miss, never a restore of what is being removed.
	r.publishWarm(warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux", FsFrozen: true,
		GuestIP: encodeIP(warmBuilderIPIdx()), GuestMac: guestMAC(warmBuilderIPIdx())})
	evicted := false
	warmBeforeHold = func(snapDir string) { evicted = unpublishWarmImage(snapDir) }
	if _, used, why, _ := warmSnapshotClone("sbx_C3", r.src, r.snap, "/k/vmlinux", 512, nil, nil); !evicted || used || why != "warm image evicted" {
		t.Fatalf("an eviction before the hold: evicted=%v used=%v why=%q", evicted, used, why)
	}
}

// THE DISK A RESTORE GETS. The image's memory caches pages of exactly one disk:
// the builder's, as it stood when the builder was frozen and paused. That disk,
// not the snapshot's own rootfs and not anything written after the freeze, is
// the one the image is published with and every restore reflinks.
func TestWarmImageCarriesTheDiskItsPageCacheBelongsTo(t *testing.T) {
	r := newWarmRig(t)
	var diskAtSnapshot string
	frozen := false
	baseCh := warmOps.ch
	warmOps.ch = func(sock string, timeout time.Duration, args ...string) ([]byte, error) {
		if args[0] == "snapshot" {
			vmsMu.Lock()
			var jail string
			for id, v := range vms {
				if isWarmBuilder(id) {
					jail = v.jailDir
				}
			}
			vmsMu.Unlock()
			b, _ := os.ReadFile(filepath.Join(jail, "rootfs.ext4"))
			diskAtSnapshot = string(b)
			if !frozen {
				return nil, errors.New("memory captured from a guest whose root fs is not frozen")
			}
		}
		return baseCh(sock, timeout, args...)
	}
	baseFreeze := warmOps.freeze
	warmOps.freeze = func(id string) (stopQuiesce, error) {
		q, err := baseFreeze(id)
		frozen = q == stopQuiesceFrozen
		return q, err
	}
	if _, err := r.capture(); err != nil {
		t.Fatal(err)
	}
	warm := filepath.Join(r.snapDir, warmDirName)
	disk, _ := os.ReadFile(filepath.Join(warm, "rootfs.ext4"))
	if diskAtSnapshot == "" || string(disk) != diskAtSnapshot {
		t.Fatalf("published disk %q, the builder's disk at the memory capture %q", disk, diskAtSnapshot)
	}
	if snap, _ := os.ReadFile(filepath.Join(r.snapDir, "rootfs.ext4")); string(snap) == string(disk) {
		t.Fatal("the image carries the snapshot's own rootfs, not the disk its boot wrote to")
	}
	var img cloneImage
	warmRestoreFn = func(_ string, i cloneImage, _, _ int, _ map[string]string, _ *egresspolicy.Wire) (string, error) {
		img = i
		return "10.42.8.8", nil
	}
	if _, used, why, err := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); !used || err != nil {
		t.Fatalf("used=%v why=%q err=%v", used, why, err)
	}
	if img.snapDir != warm || img.rootfs != filepath.Join(warm, "rootfs.ext4") || !img.thawFS {
		t.Fatalf("restored memory %s with disk %s (thaw=%v): want the image's own pair, thawed", img.snapDir, img.rootfs, img.thawFS)
	}
}

func TestDiskPressureEvictsWarmImagesAfterGarbageBeforeCaches(t *testing.T) {
	body := funcBody(t, readSource(t, "disk_reclaim.go"), "func reclaimUnderDiskPressure(")
	w := strings.Index(body, "evictWarmImagesUnderPressure()")
	for _, garbage := range []string{"snapshotOrphanSweep()", "evictDeprecatedTemplateRootfs()", "casGC(false)"} {
		if g := strings.Index(body, garbage); w < 0 || g < 0 || g > w {
			t.Fatalf("the valve must evict warm images after %s, which frees only garbage", garbage)
		}
	}
	for _, live := range []string{"evictScratchUnderPressure()", "evictCachesUnderPressure()"} {
		if l := strings.Index(body, live); l < 0 || w > l {
			t.Fatalf("the valve must evict warm images before %s", live)
		}
	}
	main := readSource(t, "main.go")
	snap := main[strings.Index(main, `case "sandbox.snapshot":`):]
	snap = snap[:strings.Index(snap, `case "sandbox.restore":`)]
	if !strings.Contains(snap, "CopyRamMb int `json:\"copyRamMb,omitempty\"`") || !strings.Contains(snap, "startWarmCapture(p.SandboxID, p.SnapshotID, p.CopyRamMb, p.WarmCapture)") {
		t.Fatal("sandbox.snapshot must hand the command's copyRamMb to the warm capture")
	}
}
