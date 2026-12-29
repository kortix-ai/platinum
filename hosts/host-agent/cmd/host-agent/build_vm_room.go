package main

// What a host that builds in VMs gives them, and whether it can.
//
// PT_BUILD_VM=1 in host.env makes it one. It is there for the time in which hosts
// go over to it one region at a time, and goes with the way builds ran before.
// Such a host never builds the old way: one that lacks a part says so and refuses.
//
// The room of its one VM is taken before there is a build:
//
//	memory   off what the host registers, so no sandbox is placed on it
//	slots    one build at a time, which is also what the host registers
//	disk     looked at before a build's VM and as long as it is there: a build that
//	         brings the disk to the reserve of the running sandboxes ends
//	CPU, IO  the weights of pt-builds.slice (build_vm.go)

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

func buildInVM() bool { return os.Getenv("PT_BUILD_VM") == "1" }

const (
	// Each of a build VM's disks, in place of a sandbox's limit. A build unpacks an
	// image, writes it as layers and copies it twice more: at a sandbox's 200 MB/s one
	// of an ordinary web app took 38 s, at this rate 25 s, as with none. With none, 5 %
	// of the reads of a sandbox beside it took over 1.6 ms, at this rate over 0.25 ms.
	buildVMDiskMBps = 1000
	buildVMDiskIOPS = 50_000

	// buildVMWireVersion is the vmBuildV this agent registers:
	//
	//	1  its template builds run in VMs.
	buildVMWireVersion = 1

	buildVMSlots = 1
	// What the VM takes beside its guest's memory: the hypervisor, and page tables.
	buildVMOverheadMb = 512
)

// buildsBesideVMs refuses a build that would run on a host that builds in VMs. Every
// build function asks it first; in a VM they all run (build_vm_guest.go).
func buildsBesideVMs() error {
	if buildInVM() {
		return errors.New("this host builds in VMs, and cannot do this build in one yet")
	}
	return nil
}

// buildSlotCount is how many builds this host runs at once (buildGate).
func buildSlotCount() int {
	if buildInVM() {
		return buildVMSlots
	}
	return 2
}

// buildVMCPU is how many CPUs a build VM has on a host with cpus: up to half of
// them, which is what pt-builds.slice gives all builds, but no more than 16. A build
// tool starts a job per CPU, and each takes memory.
func buildVMCPU(cpus int) int { return min(max(cpus/2, 4), 16) }

// buildVMRamGiB is the memory of a build VM: what any build may hold (build_memory.go),
// but no more than 16 GiB, as a sandbox can never have it. The hungriest real build
// measured took 12.5 GiB, with 48 jobs; in the VM one runs far fewer.
func buildVMRamGiB() int { return min(16, buildMemoryGiB()) }

// buildVMReserveMb is the memory a host keeps for its build VMs.
func buildVMReserveMb() int {
	if !buildInVM() {
		return 0
	}
	return buildVMSlots * (buildVMRamGiB()<<10 + buildVMOverheadMb)
}

// buildVMCapability is buildVMWireVersion on a host that builds in VMs and has all
// it takes, else 0. The control plane drops the key at every register, so it can
// fall.
func buildVMCapability() int {
	if !buildInVM() {
		return 0
	}
	if err := buildVMLacks(); err != nil {
		log.Printf("[build-vm] this host cannot build in VMs, and builds no other way: %v", err)
		return 0
	}
	return buildVMWireVersion
}

// buildVMLacks names what this host lacks to build in a VM, as far as can be seen
// without starting one (checkBuildVM does).
func buildVMLacks() error {
	if st, err := os.Stat(buildVMImage()); err != nil || !st.Mode().IsRegular() {
		return fmt.Errorf("no builder image %s (infra/build-vm/build-image.sh)", buildVMImage())
	}
	if !useBuildSlice() {
		return errors.New("no " + buildsSlice)
	}
	if g, _ := guestInputConfig(); l2Mode() != l2iso.ModeEnforce || g.Mode != l2iso.ModeEnforce {
		return errors.New("guests are not kept apart: PT_L2_ISOLATION and PT_GUEST_INPUT must enforce")
	}
	return nil
}

// buildVMRootGb is the size of a build VM's own disk, in which an image is up to
// about four times: its layers, one being written, and what the template is made
// from. maxSizeMb is the most the template may take, 0 for no limit. The file is
// sparse.
func buildVMRootGb(maxSizeMb int) int {
	if maxSizeMb <= 0 {
		return 128
	}
	return min(max(4*maxSizeMb/1024+8, 64), 256)
}

// buildVMRoom refuses a build whose disks this host may not have the space for:
// all that rootGb and a template of outBytes can take, and what is kept free. One
// build runs at a time, so there is no other to count.
func buildVMRoom(rootGb int, outBytes int64) error {
	avail, total, ok := dataDiskStatfs()
	if !ok {
		return errors.New("the free space of the data disk is not known")
	}
	need, keep := int64(rootGb)<<30+outBytes, ownStoreKeep(total)
	if avail-need <= keep {
		return fmt.Errorf("no room on this host for a build: it and its template take up to %d GiB, and of the %d GiB free, %d GiB are kept",
			need>>30, avail>>30, keep>>30)
	}
	return nil
}

// buildVMDiskShort: sandboxes are about to run out of disk. buildVMDiskLook is how often
// a build is measured against that. Vars for the tests.
var (
	buildVMDiskShort = dataReserve.insideLine
	buildVMDiskLook  = time.Second
)

var errBuildVMDiskFull = errors.New("the host ran short of disk space, so the build was ended")

// buildVMChecked is whether a VM did a build's work here since the agent started.
var buildVMChecked struct {
	sync.Mutex
	ok bool
}

// ensureBuildVMWorks starts a VM that does what every build does, once: it reads a
// disk, writes one, and the host reads that one in its jail. Until that worked every
// build tries it again, and is refused when it does not.
func ensureBuildVMWorks(ctx context.Context) error {
	c := &buildVMChecked
	c.Lock()
	defer c.Unlock()
	if c.ok {
		return nil
	}
	err := buildVMLacks()
	if err == nil {
		err = checkBuildVM(ctx)
	}
	if err != nil {
		if ctx.Err() == nil {
			captureErr(err, "build_vm.check", nil)
		}
		return fmt.Errorf("this host cannot build in a VM now: %w", err)
	}
	c.ok = true
	return nil
}

// checkBuildVM is ensureBuildVMWorks' VM. A var for the tests.
var checkBuildVM = func(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	t0 := time.Now()
	const out = "build-out.raw"
	err := runBuildVM(ctx, buildVMJob{
		RootDiskGb: buildVMRootGb(1),
		Disks: func(_ context.Context, jail string) error {
			f, err := os.OpenFile(filepath.Join(jail, out), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
			if err != nil {
				return err
			}
			defer f.Close()
			return f.Truncate(16 << 20)
		},
		Cmd: []string{"sh", "-c", `for b in /sys/block/vd*; do
			[ "$(cat "$b/serial")" != pt-build-out ] || exec mkfs.ext4 -q "/dev/${b##*/}" >&2; done; echo "no disk" >&2; exit 1`},
		Collect: func(ctx context.Context, jail string, _ []byte) error {
			said, err := guestFS(filepath.Join(jail, out), "dumpe2fs", "-h", filepath.Join(jail, out)).readOnly().until(ctx).combinedOutput()
			if err != nil {
				return fmt.Errorf("read its disk: %w: %.200s", err, said)
			}
			return nil
		},
	})
	var ended *buildVMExit
	if errors.As(err, &ended) {
		return fmt.Errorf("%w: %.200s", err, ended.Result)
	}
	if err == nil {
		log.Printf("[build-vm] checked: a VM starts, writes its disk and is gone in %s", time.Since(t0).Round(time.Millisecond))
	}
	return err
}

// checkBuildVMAtStart finds a broken host before a build does.
func checkBuildVMAtStart(ctx context.Context) {
	if !buildInVM() {
		return
	}
	buildGate <- struct{}{}
	defer releaseBuildSlot()
	if err := ensureBuildVMWorks(ctx); err != nil {
		log.Printf("[build-vm] %v", err)
	}
}
