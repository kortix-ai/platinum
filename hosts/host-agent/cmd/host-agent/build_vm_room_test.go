package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func TestOnlyAHostThatBuildsInVMsKeepsRoomForThem(t *testing.T) {
	t.Setenv("PT_BUILD_VM", "")
	if buildVMReserveMb() != 0 || buildSlotCount() != 2 {
		t.Errorf("without PT_BUILD_VM: %d MB, %d slots", buildVMReserveMb(), buildSlotCount())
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
	reg := funcBody(t, srcOf(t, "main.go"), "func register() (string, error) {")
	for _, want := range []string{"ram -= gpuScrubReserveMb() + buildVMReserveMb()", `"buildSlots": cap(buildGate)`} {
		if !strings.Contains(reg, want) {
			t.Errorf("the host does not register %s", want)
		}
	}
}

func TestAHostThatLacksAPartDoesNotBuildInVMs(t *testing.T) {
	old, oldSlice := dataRoot, useBuildSliceV.Load()
	t.Cleanup(func() { dataRoot = old; useBuildSliceV.Store(oldSlice) })
	for _, c := range []struct {
		name  string
		lose  func()
		lacks string
	}{
		{"all of it", func() {}, ""},
		{"no image", func() { os.Remove(buildVMImage()) }, "no builder image"},
		{"no slice", func() { useBuildSliceV.Store(false) }, "no " + buildsSlice},
		{"spoofing only counted", func() { t.Setenv("PT_L2_ISOLATION", string(l2iso.ModeAudit)) }, "must enforce"},
		{"the way to the host only counted", func() { t.Setenv("PT_GUEST_INPUT", string(l2iso.ModeAudit)) }, "must enforce"},
	} {
		dataRoot = t.TempDir()
		useBuildSliceV.Store(true)
		for k, v := range map[string]string{"PT_L2_ISOLATION": "enforce", "PT_GUEST_INPUT": ""} {
			t.Setenv(k, v)
		}
		if err := os.MkdirAll(filepath.Dir(buildVMImage()), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(buildVMImage(), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		c.lose()
		if err := buildVMLacks(); (err == nil) != (c.lacks == "") || err != nil && !strings.Contains(err.Error(), c.lacks) {
			t.Errorf("%s: %v", c.name, err)
		}
	}
}

// A check that failed is made again; one that passed is not.
func TestABuildIsRefusedUntilAVMWorks(t *testing.T) {
	old, oldSlice, oldCheck := dataRoot, useBuildSliceV.Load(), checkBuildVM
	t.Cleanup(func() {
		dataRoot, checkBuildVM, buildVMChecked.ok = old, oldCheck, false
		useBuildSliceV.Store(oldSlice)
	})
	dataRoot, buildVMChecked.ok = t.TempDir(), false
	useBuildSliceV.Store(true)
	t.Setenv("PT_L2_ISOLATION", "enforce")
	t.Setenv("PT_GUEST_INPUT", "")
	tried, works := 0, errors.New("no /dev/kvm")
	checkBuildVM = func(context.Context) error { tried++; return works }
	if err := ensureBuildVMWorks(context.Background()); err == nil || tried != 0 {
		t.Errorf("without an image: err %v, %d VMs", err, tried)
	}
	_ = os.MkdirAll(filepath.Dir(buildVMImage()), 0o755)
	_ = os.WriteFile(buildVMImage(), nil, 0o600)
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

func TestABuildVMsDiskFollowsTheTemplates(t *testing.T) {
	for mb, gb := range map[int]int{0: 128, 1: 64, 14 << 10: 64, 20 << 10: 88, 1 << 20: 256} {
		if got := buildVMRootGb(mb); got != gb {
			t.Errorf("a template of up to %d MB: a disk of %d GiB, want %d", mb, got, gb)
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
