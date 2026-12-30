package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func TestOnlyAHostThatBuildsInVMsKeepsRoomForThem(t *testing.T) {
	t.Setenv("PT_BUILD_VM", "")
	if buildVMReserveMb() != 0 || buildSlotCount() != 2 || buildVMCapability() != 0 {
		t.Errorf("without PT_BUILD_VM: %d MB, %d slots, vmBuildV %d", buildVMReserveMb(), buildSlotCount(), buildVMCapability())
	}
	t.Setenv("PT_BUILD_VM", "1")
	old := buildMemoryGiB
	t.Cleanup(func() { buildMemoryGiB = old })
	for most, want := range map[int]int{32: 16<<10 + 512, 7: 7<<10 + 512} {
		buildMemoryGiB = func() int { return most }
		if buildVMReserveMb() != want || buildSlotCount() != 1 {
			t.Errorf("with it, and %d GiB for a build: %d MB, %d slots", most, buildVMReserveMb(), buildSlotCount())
		}
	}
	if railpackCapability() != railpackWireVersion || ownStoreCapability() != ownStoreWireVersion {
		t.Errorf("before a VM was tried it registers railpackV %d, ownStoreV %d, which no heartbeat raises", railpackCapability(), ownStoreCapability())
	}
	reg := funcBody(t, srcOf(t, "main.go"), "func register() (string, error) {")
	for _, want := range []string{"ram -= gpuScrubReserveMb() + buildVMReserveMb()", `"buildSlots": cap(buildGate)`, `["vmBuildV"] = buildVMCapability()`} {
		if !strings.Contains(reg, want) {
			t.Errorf("the host does not register %s", want)
		}
	}
}

// On a host that builds in VMs no build runs beside one, and one that waits for its turn
// ends with its context.
func TestAHostThatBuildsInVMsBuildsNoOtherWay(t *testing.T) {
	t.Setenv("PT_BUILD_VM", "1")
	ctx := context.Background()
	for name, build := range map[string]func() (string, error){
		"image": func() (string, error) {
			return buildTemplateFromImage(ctx, "", "x", "x", "", "", nil, 0, 0, "/nowhere")
		},
		"spec": func() (string, error) { return buildTemplateFromSpec("", "", "x", "x", nil, "", 0, 0, "/nowhere") },
		"context": func() (string, error) {
			return buildTemplateFromContext(ctx, "", "", "x", "k", "", "", nil, nil, buildEnv{}, 0, 0, "/nowhere")
		},
		"git": func() (string, error) {
			return buildTemplateFromGit(ctx, "", "", "x", "file:///nowhere", "", "", "", "", repoToken{}, nil, nil, buildEnv{}, 0, 0, "/nowhere")
		},
	} {
		if _, err := build(); err == nil || !strings.HasPrefix(err.Error(), "this host builds in VMs") {
			t.Errorf("%s: err = %v", name, err)
		}
	}

	for range cap(buildGate) {
		buildGate <- struct{}{}
	}
	waits, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if err := acquireBuildSlotFor(waits, "tpl_wait"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("a build that waits: %v", err)
	}
	for range cap(buildGate) {
		releaseBuildSlot()
	}
	if err := acquireBuildSlotFor(waits, "tpl_wait"); err == nil || len(buildGate) != 0 {
		t.Errorf("one that is over took a slot: %v, %d taken", err, len(buildGate))
	}
}

// hostForBuildVMs is a host with all that a build in a VM takes, as far as files say.
func hostForBuildVMs(t *testing.T) {
	t.Helper()
	old, oldSlice, oldStatfs, oldOK := dataRoot, useBuildSliceV.Load(), buildVMStatfs, buildVMChecked.ok.Load()
	t.Cleanup(func() {
		dataRoot, buildVMStatfs = old, oldStatfs
		useBuildSliceV.Store(oldSlice)
		buildVMChecked.ok.Store(oldOK)
	})
	dataRoot = t.TempDir()
	buildVMStatfs = func() (int64, int64, bool) { return 1 << 40, 1 << 40, true }
	useBuildSliceV.Store(true)
	buildVMChecked.ok.Store(false)
	bin := filepath.Join(dataRoot, "bin")
	for _, f := range []string{buildVMImage(), canonicalKernelPath(), filepath.Join(dataRoot, "builds", "invm-agent"), filepath.Join(dataRoot, "builds", "pt-ka"),
		filepath.Join(bin, "template-from-docker.sh"), filepath.Join(bin, "kernel-lib.sh")} {
		_ = os.MkdirAll(filepath.Dir(f), 0o755)
		if err := os.WriteFile(f, []byte(filepath.Base(f)), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	mksquashfs(t, `echo disk > "$2"`)
	for k, v := range map[string]string{"PT_BUILD_VM": "1", "PT_L2_ISOLATION": "enforce", "PT_GUEST_INPUT": "", "INVM_AGENT": "", "PT_KA": "",
		"PT_TEMPLATE_BUILDER": filepath.Join(bin, "template-from-docker.sh"), "PATH": bin + ":" + os.Getenv("PATH")} {
		t.Setenv(k, v)
	}
}

// mksquashfs has the host of hostForBuildVMs make its tools disk with script.
func mksquashfs(t *testing.T, script string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dataRoot, "bin", "mksquashfs"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// A host says it can once a VM did a build's work, and as long as it lacks nothing.
func TestVMBuildsAreReportedOnlyWithAllTheyTake(t *testing.T) {
	for _, c := range []struct {
		name string
		lose func()
	}{
		{"no image", func() { os.Remove(buildVMImage()) }},
		{"no slice", func() { useBuildSliceV.Store(false) }},
		{"spoofing only counted", func() { t.Setenv("PT_L2_ISOLATION", string(l2iso.ModeAudit)) }},
		{"the way to the host only counted", func() { t.Setenv("PT_GUEST_INPUT", string(l2iso.ModeAudit)) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			hostForBuildVMs(t)
			if got := buildVMCapability(); got != 0 {
				t.Errorf("before a VM was tried: %d", got)
			}
			buildVMChecked.ok.Store(true)
			if got := buildVMCapability(); got != buildVMWireVersion {
				t.Errorf("when one worked: %d", got)
			}
			c.lose()
			if got := buildVMCapability(); got != 0 || buildVMChecked.ok.Load() {
				t.Errorf("%d, and what it lost is not looked at again: %v", got, buildVMChecked.ok.Load())
			}
		})
	}
	beat := funcBody(t, srcOf(t, "main.go"), "func heartbeatLoop(ctx context.Context) {")
	if !strings.Contains(beat, `body["vmBuildV"] = buildVMCapability()`) {
		t.Error("it is not in the heartbeat")
	}
}

// The check goes the whole way of a build, and what it finds rises and falls with it.
func TestAHostSaysWhatItsLastCheckFound(t *testing.T) {
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skip("needs e2fsprogs")
	}
	f := newFakeBuildVM(t)
	hostForBuildVMs(t)
	oldEvery, oldAgain, oldMax := buildVMCheckEvery, buildVMCheckAgain, buildVMCheckAgainMax
	buildVMCheckEvery, buildVMCheckAgain, buildVMCheckAgainMax = time.Millisecond, time.Millisecond, time.Millisecond
	var broken atomic.Bool
	buildVMOps.boot = func(id string, _ uint32, _, _ int) error {
		if broken.Load() {
			return errors.New("ch start")
		}
		out := filepath.Join(dataRoot, "vms", id, buildVMOut)
		if said, err := exec.Command("mkfs.ext4", "-q", "-F", out).CombinedOutput(); err != nil {
			t.Errorf("%v: %s", err, said)
		}
		f.mu.Lock()
		defer f.mu.Unlock()
		f.alive, f.torn = true, false
		return nil
	}
	f.logs = guestOutput("", `{"OK":true}`, 0)
	says := func(what string, want int) {
		t.Helper()
		for end := time.Now().Add(20 * time.Second); buildVMCapability() != want; time.Sleep(time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("%s: vmBuildV never got %d", what, want)
			}
		}
	}

	mksquashfs(t, "exit 1")
	if err := ensureBuildVMWorks(context.Background()); err == nil || !strings.HasPrefix(err.Error(), "this host cannot build in a VM now: build tools: mksquashfs") {
		t.Errorf("without its tools: %v", err)
	}
	mksquashfs(t, `echo disk > "$2"`)
	for said, want := range map[string]string{"": "without its result", `{"Error":"podman: not found"}`: "podman: not found"} {
		f.logs = guestOutput("", said, 0)
		if err := ensureBuildVMWorks(context.Background()); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("a guest that says %q: %v", said, err)
		}
	}
	f.logs = guestOutput("", `{"OK":true}`, 0)

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Go(func() { keepBuildVMChecked(ctx) })
	stop := func() { cancel(); wg.Wait() }
	defer func() {
		stop()
		buildVMCheckEvery, buildVMCheckAgain, buildVMCheckAgainMax = oldEvery, oldAgain, oldMax
	}()
	says("a VM works", buildVMWireVersion)

	// One that does not start is found by a build, and the build after it is refused.
	broken.Store(true)
	fetch := fetchBuildContext
	defer func() { fetchBuildContext = fetch }()
	fetchBuildContext = func(_ context.Context, _, to string) error { return os.WriteFile(to, []byte("src"), 0o600) }
	build := func() error {
		_, err := buildTemplateInVM(context.Background(), buildVMRequest{Op: "template.build_from_context"}, "key", filepath.Join(dataRoot, "templates", "x", "rootfs.ext4"))
		return err
	}
	if err := build(); err == nil || !strings.Contains(err.Error(), "ch start") {
		t.Errorf("err = %v", err)
	}
	if buildVMCapability() != 0 {
		t.Error("a VM did not start, and the host still says it can")
	}
	if err := build(); err == nil || !strings.HasPrefix(err.Error(), "this host cannot build in a VM now: ") {
		t.Errorf("err = %v", err)
	}
	broken.Store(false)
	says("a mended host", buildVMWireVersion)

	// What a customer's build ends with says nothing of the host.
	fetchBuildContext = func(context.Context, string, string) error { return errors.New("no such upload") }
	if err := build(); err == nil || buildVMCapability() == 0 {
		t.Errorf("%v, and the host says %d", err, buildVMCapability())
	}
	fetchBuildContext = func(_ context.Context, _, to string) error { return os.WriteFile(to, []byte("src"), 0o600) }
	const ready = `{"ready":true}` + "\n"
	checked := checkBuildVM
	defer func() { checkBuildVM = checked }()
	checks := 0
	checkBuildVM = func(ctx context.Context) error { checks++; return checked(ctx) }
	for name, logs := range map[string]func(buildVMReq) (buildVMResp, error){
		"a step fails": guestOutput(ready, `{"Error":"step 3"}`, 1),
		"no result":    guestOutput(ready, "", 0),
		"the VM dies": func(r buildVMReq) (buildVMResp, error) {
			if r.Offset < int64(len(ready)) {
				a, err := guestOutput(ready, "", 0)(r)
				*a.Running = true
				return a, err
			}
			_ = buildVMOps.kill("itself", buildVMProc{})
			return buildVMResp{}, errors.New("gone")
		},
	} {
		for range 3 {
			f.logs = logs
			if err := build(); err == nil || buildVMCapability() == 0 || checks > 0 {
				t.Errorf("%s: %v, and the host says %d after %d checks", name, err, buildVMCapability(), checks)
			}
		}
	}

	// One whose guest cannot even begin is broken, and is looked at again.
	stop()
	falls := func(what string) {
		t.Helper()
		buildVMChecked.ok.Store(true)
		if err := build(); err == nil || buildVMCapability() != 0 {
			t.Errorf("%s: %v, and the host says %d", what, err, buildVMCapability())
		}
	}
	f.logs = guestOutput("", "mount: no such disk", 32)
	falls("no tools in the VM")
	f.logs = guestOutput("", `{"Error":"build VM: no disk pt-kmod"}`, 1)
	falls("no modules in the VM")
	if err := os.WriteFile(filepath.Join(dataRoot, "templates", "_kernel", "vmlinux"), []byte("Linux version 6.8.0-none (x) #1"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.logs = guestOutput(ready, `{"OK":true}`, 0)
	falls("no modules on the host")
}

// A check that failed is made again; one that passed is not.
func TestABuildIsRefusedUntilAVMWorks(t *testing.T) {
	hostForBuildVMs(t)
	oldCheck := checkBuildVM
	t.Cleanup(func() { checkBuildVM = oldCheck })
	tried, works := 0, errors.New("no /dev/kvm")
	checkBuildVM = func(context.Context) error { tried++; return works }
	image, _ := os.ReadFile(buildVMImage())
	os.Remove(buildVMImage())
	if err := ensureBuildVMWorks(context.Background()); err == nil || tried != 0 {
		t.Errorf("without an image: err %v, %d VMs", err, tried)
	}
	_ = os.WriteFile(buildVMImage(), image, 0o600)
	if err := ensureBuildVMWorks(context.Background()); !errors.Is(err, works) || tried != 1 {
		t.Errorf("err %v after %d VMs", err, tried)
	}
	works = nil
	for range 3 {
		if err := ensureBuildVMWorks(context.Background()); err != nil || tried != 2 {
			t.Errorf("err %v after %d VMs", err, tried)
		}
	}
}

func TestABuildNeedsRoomForAllItMayTake(t *testing.T) {
	for mb, gb := range map[int]int{0: 128, 1: 64, 14 << 10: 64, 20 << 10: 88, 1 << 20: 256} {
		if got := buildVMRootGb(mb); got != gb {
			t.Errorf("a template of up to %d MB: a disk of %d GiB, want %d", mb, got, gb)
		}
	}
	old := dataRoot
	t.Cleanup(func() { dataRoot = old })
	dataRoot = t.TempDir()
	avail, total, ok := dataDiskStatfs()
	if !ok {
		t.Skip("no statfs here")
	}
	free := avail - ownStoreKeep(total)
	if err := buildVMRoom(0, free+1<<30); err == nil || !strings.Contains(err.Error(), "no room on this host") {
		t.Errorf("err = %v", err)
	}
	if free > 2<<30 {
		if err := buildVMRoom(0, free-1<<30); err != nil {
			t.Error(err)
		}
	}
}

func TestBuildVME2ECheck(t *testing.T) {
	buildVMHost(t)
	if err := checkBuildVM(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// A build VM's share of the host is its own, whatever a sandbox's is.
func TestBuildVMShare(t *testing.T) {
	t.Setenv(envVMDiskMBps, "200")
	t.Setenv(envVMDiskIOPS, "10000")
	t.Setenv(envVMNetMbps, "500")
	if l := vmRateLimitsFor(buildVMPrefix + "1"); l.DiskMBps != buildVMDiskMBps || l.DiskIOPS != buildVMDiskIOPS || l.NetMbps != 500 {
		t.Errorf("a build VM's limits: %s", l)
	}
	if l := vmRateLimitsFor("sbx_1"); l.DiskMBps != 200 || l.DiskIOPS != 10000 {
		t.Errorf("a sandbox's limits: %s", l)
	}
	for cpus, want := range map[int]int{2: 4, 6: 4, 16: 8, 48: 16, 96: 16} {
		if got := buildVMCPU(cpus); got != want {
			t.Errorf("on %d CPUs it has %d, want %d", cpus, got, want)
		}
	}
}
