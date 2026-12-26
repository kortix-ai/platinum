//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const goodScrub = `{"ok":true,"device":"10de:2330","uuid":"GPU-1","total":85899345920,"free":85362475008,"scrubbed":85358280704,"verified":85358280704,"ms":9000}`

var realScrubGPUInVM = scrubGPUInVM

// newScrubHost is a GPU host whose hypervisor is a script: it notes its name,
// arguments and lock, then runs vm. $G is the tree, $BDF the device.
func newScrubHost(t *testing.T, vm string) *gpuTree {
	t.Helper()
	h := newPerVMHarness(t)
	h.now = time.Now()
	g := newGPUTree(t)
	scrubGPUInVM = realScrubGPUInVM
	snapshotLaunchState(t)
	setLaunchMode(launchMode{Reason: "no systemd in a test"})
	src, _ := fakeCH(t)
	fakeSetpriv(t, false)
	fakePrlimit(t, 0)
	g.must(os.WriteFile(src, []byte(`#!/bin/sh
G=`+g.root+`
for a; do case "$a" in path=*/bus/pci/devices/*) BDF=${a##*/} ;; esac; done
echo "$0 $*" > $G/ran.$BDF
readlink /proc/self/fd/3 > $G/lock.$BDF
cat $G/sys/bus/pci/devices/$BDF/reset > $G/reset-before.$BDF
: > $G/sys/bus/pci/devices/$BDF/reset
`+vm), 0o755))
	g.must(os.MkdirAll(filepath.Dir(gpuScrubImage()), 0o755))
	g.must(os.WriteFile(gpuScrubImage(), []byte("image"), 0o644))
	return g
}

func (g *gpuTree) read(name string) string { return sysfsString(filepath.Join(g.root, name)) }

func receiptLine(body string) string {
	return `printf '[    2.1] noise\r\n\nPT-GPU-SCRUB %s\r\n' '` + body + "'\n"
}

// A released GPU goes reset, scrub VM, reset, free. While the VM runs, nobody can
// claim the device, the VM's user alone can open it, and nothing that looks for
// sandboxes' hypervisors sees one.
func TestGPUIsScrubbedInAVMBeforeItIsFree(t *testing.T) {
	g := newScrubHost(t, "while [ ! -e $G/go ]; do sleep 0.01; done\n"+receiptLine(goodScrub))
	t.Cleanup(func() { _ = os.WriteFile(g.root+"/go", nil, 0o644) })
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	startGPUs()
	waitGPU(t, "the scrub VM", func() bool { return g.read("reset-before."+gpuA) != "" })
	if got := g.read("reset-before." + gpuA); got != "1" {
		t.Fatalf("scrubbed before its reset (%q)", got)
	}
	if s := gpuStateOf(gpuA); s != "resetting" || gpuCapacity() != 1 {
		t.Fatalf("state %s, capacity %d while it is scrubbed", s, gpuCapacity())
	}
	uid := 0
	chUIDs.mu.Lock()
	for u, r := range chUIDs.recs {
		if r.Sandbox == "gpu-scrub-"+gpuA && r.PID > 0 {
			uid = u
		}
	}
	chUIDs.mu.Unlock()
	if uid == 0 || !g.canOpen("1", uid) || g.canOpen("1", uid+1) {
		t.Fatalf("want the device open to the scrub VM's user (%d) alone", uid)
	}
	ran := g.read("ran." + gpuA)
	prog := strings.Fields(ran)[0]
	if filepath.Base(prog) != gpuScrubProgram || len(gpuScrubProgram) > 15 || isCHArgv0(prog) || commMayBeCH(gpuScrubProgram) {
		t.Fatalf("%s passes for a sandbox's hypervisor", prog)
	}
	if strings.Contains(ran, "--api-socket") || strings.Contains(ran, "--net") || strings.Contains(ran, "--vsock") {
		t.Fatalf("a scrub VM has no way in or out: %s", ran)
	}
	for _, want := range []string{"--kernel " + canonicalKernelPath() + " ", "path=" + gpuScrubImage() + ",readonly=on", "init=/usr/sbin/pt-gpu-scrub", "--device path=" + gpuPath(gpuA)} {
		if !strings.Contains(ran, want) {
			t.Fatalf("no %q in %s", want, ran)
		}
	}
	if got := g.read("lock." + gpuA); !strings.HasSuffix(got, ".gpu-"+gpuA+".lock") {
		t.Fatalf("the VM does not hold the device's lock (fd 3 is %q): the next agent would not wait for it", got)
	}

	g.must(os.WriteFile(g.root+"/go", nil, 0o644))
	waitGPU(t, "free", func() bool { return gpuStateOf(gpuA) == "free" })
	if !g.wasReset(gpuA) {
		t.Fatal("not reset after the scrub")
	}
	if g.canOpen("1", uid) {
		t.Fatal("still open to the scrub VM's user")
	}
	chUIDs.reconcile()
	chUIDs.mu.Lock()
	defer chUIDs.mu.Unlock()
	if len(chUIDs.recs) != 0 {
		t.Fatalf("the scrub VM kept its user: %v", chUIDs.recs)
	}
}

// Whatever keeps the memory from being proven clear keeps the GPU from everyone.
func TestGPUThatIsNotProvenClearIsQuarantined(t *testing.T) {
	prev := gpuScrubTimeout
	t.Cleanup(func() { gpuScrubTimeout = prev })
	for name, tc := range map[string]struct{ vm, why string }{
		"no image":         {"rm", "no scrub image"},
		"the VM fails":     {receiptLine(goodScrub) + "echo 'no such device' >&2; exit 1\n", "exit status 1"},
		"no receipt":       {"echo 'Kernel panic'\n", "0 receipts, want 1"},
		"a bad scrub":      {receiptLine(`{"ok":false,"error":"cuInit: CUDA_ERROR_NO_DEVICE (100)"}`), "cuInit: CUDA_ERROR_NO_DEVICE (100)"},
		"it hangs":         {receiptLine(goodScrub) + "sleep 60\n", "not done after"},
		"too little of it": {receiptLine(strings.ReplaceAll(goodScrub, "85358280704", "42949672960")), "only 40960 MiB cleared"},
	} {
		t.Run(name, func(t *testing.T) {
			g := newScrubHost(t, tc.vm)
			gpuScrubTimeout = 5 * time.Second
			if tc.vm == "rm" {
				g.must(os.Remove(gpuScrubImage()))
			}
			if name == "it hangs" {
				gpuScrubTimeout = 300 * time.Millisecond
			}
			g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
			startGPUs()
			waitGPU(t, "quarantined", func() bool { return gpuStateOf(gpuA) == "quarantined" })
			if why := gpuReport()[0]["why"]; !strings.Contains(why, "memory scrub: ") || !strings.Contains(why, tc.why) || len(why) > 500 {
				t.Fatalf("why: %s", why)
			}
			if gpuCapacity() != 0 {
				t.Fatal("still counted as capacity")
			}
			if _, _, err := claimGPUs("sbx_b", 1); err == nil {
				t.Fatal("handed out")
			}
		})
	}
}

// An agent that starts beside a scrub VM of the one before it ends that VM, and no
// sandbox's.
func TestGPUStartEndsAnOrphanScrubVM(t *testing.T) {
	h := newPerVMHarness(t)
	g := newGPUTree(t)
	g.hypervisor("41", "sbx_live")
	g.must(os.WriteFile(g.root+"/proc/41/comm", []byte("cloud-hyperviso\n"), 0o644))
	g.must(os.MkdirAll(g.root+"/proc/42", 0o755))
	g.must(os.WriteFile(g.root+"/proc/42/comm", []byte(gpuScrubProgram+"\n"), 0o644))
	initGPUs()
	if len(h.killed) != 1 || h.killed[0] != 42 {
		t.Fatalf("killed %v, want the scrub VM alone", h.killed)
	}
}

func TestGPUScrubReceipt(t *testing.T) {
	line := func(edit ...string) string {
		return gpuScrubPrefix + strings.NewReplacer(edit...).Replace(goodScrub) + "\r\n"
	}
	for _, tc := range []struct{ name, console, why string }{
		{"good", "[ 1.0] nvidia: loading\r\n\n" + line(), ""},
		{"none", "", "0 receipts"},
		{"two", line() + line(), "2 receipts"},
		{"cut short", line()[:80], "unreadable receipt"},
		{"another GPU's", line("10de:2330", "10de:2331"), `the receipt is for a "10de:2331"`},
		{"not all read back", line(`"verified":85358280704`, `"verified":85356183552`), "does not add up"},
		{"nothing", line("85358280704", "0"), "does not add up"},
		{"more than there is", line(`"total":85899345920`, `"total":8589934592`), "does not add up"},
		// 2% of what could be allocated was not.
		{"part of what was free", line("85358280704", "83655225344"), "only 79779 MiB cleared"},
		// All that was free, on a GPU with 8 GiB taken.
		{"much was not free", line("85358280704", "77309411328", "85362475008", "77309411328"), "only 73728 MiB cleared"},
	} {
		_, err := readGPUScrubReceipt(tc.console, "10de:2330")
		if (err == nil) != (tc.why == "") || err != nil && !strings.Contains(err.Error(), tc.why) {
			t.Errorf("%s: %v, want %q", tc.name, err, tc.why)
		}
	}
}

// Where a VM cannot be given a GPU, no scrub VM is either.
func TestGPUIsNotScrubbedWhereNoVMCanHaveIt(t *testing.T) {
	g := newScrubHost(t, receiptLine(goodScrub))
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	initGPUs()
	gpuMu.Lock()
	gpuLaunchErr = errors.New("no uid per VM")
	gpuMu.Unlock()
	startGPUResets()
	waitGPU(t, "quarantined", func() bool { return gpuStateOf(gpuA) == "quarantined" })
	if g.read("ran."+gpuA) != "" {
		t.Fatal("a scrub VM was started")
	}
}

// A host that lets go of all its GPUs at once does not start a VM for each.
func TestGPUScrubsAreBounded(t *testing.T) {
	g := newScrubHost(t, "while [ ! -e $G/go ]; do sleep 0.01; done\n"+receiptLine(goodScrub))
	t.Cleanup(func() { _ = os.WriteFile(g.root+"/go", nil, 0o644) })
	for i := 1; i <= 7; i++ {
		g.device(fmt.Sprintf("0000:%02x:00.0", i), "0x030200", fmt.Sprint(i), "vfio-pci", "flr")
	}
	running := func() int { m, _ := filepath.Glob(g.root + "/ran.*"); return len(m) }
	startGPUs()
	waitGPU(t, "4 scrub VMs", func() bool { return running() == 4 })
	time.Sleep(100 * time.Millisecond)
	if n := running(); n != 4 {
		t.Fatalf("%d scrub VMs at once", n)
	}
	g.must(os.WriteFile(g.root+"/go", nil, 0o644))
	waitGPU(t, "all free", func() bool {
		for _, d := range gpuReport() {
			if d["state"] != "free" {
				return false
			}
		}
		return true
	})
}

// On a real host the VM is in a scope that ends it even with no agent there, and
// that no lookup of a sandbox's hypervisor matches.
func TestGPUScrubScope(t *testing.T) {
	snapshotLaunchState(t)
	t.Setenv("ADMIN_TOKEN", "must-not-reach-ch")
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	cmd := gpuScrubCmd("gpu-scrub-"+gpuA, []string{"/usr/bin/prlimit", "x"})
	argv := strings.Join(cmd.Args, " ")
	for _, want := range []string{"systemd-run --scope ", " --unit=pt-gpu-scrub-" + gpuA + "-", " --slice=pt-vms.slice ", " --property=MemoryMax=4352M ", " --property=RuntimeMaxSec=75 ", " -- /usr/bin/prlimit x"} {
		if !strings.Contains(argv, want) {
			t.Errorf("no %q in %s", want, argv)
		}
	}
	if strings.Contains(strings.Join(cmd.Env, " "), "must-not-reach-ch") {
		t.Error("the agent's credentials reach the scrub VM")
	}
}
