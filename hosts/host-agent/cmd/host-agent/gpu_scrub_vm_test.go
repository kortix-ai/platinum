//go:build linux

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const goodScrub = `{"ok":true,"version":"` + gpuScrubVersion + `","device":"10de:2330","uuid":"GPU-0a1b2c3d-0000-4000-8000-000000000001","total":85899345920,"free":85362475008,"scrubbed":85358280704,"verified":85358280704,"zeroed":85358280704,"ms":9000}`

var realScrubGPUInVM = scrubGPUInVM

// newScrubHost is a GPU host whose hypervisor is a script: it notes its name,
// arguments and lock, then runs vm. $G is the tree, $BDF the device, $BUS its
// bus number.
func newScrubHost(t *testing.T, vm string) *gpuTree {
	t.Helper()
	h := newPerVMHarness(t)
	h.now = time.Now()
	g := newGPUTree(t)
	scrubGPUInVM = realScrubGPUInVM
	snapshotLaunchState(t)
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	confirm := scopeConfirmMax
	scopeConfirmMax = 20 * time.Millisecond // a script's program is its shell, never the one looked for
	t.Cleanup(func() { scopeConfirmMax = confirm })
	bin := t.TempDir()
	g.must(os.WriteFile(filepath.Join(bin, "systemd-run"), []byte("#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done; shift\nexec \"$@\"\n"), 0o755))
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	src, _ := fakeCH(t)
	fakeSetpriv(t, false)
	fakePrlimit(t, 0)
	g.must(os.WriteFile(src, []byte(`#!/bin/sh
G=`+g.root+`
for a; do case "$a" in path=*/bus/pci/devices/*) BDF=${a##*/} ;; esac; done
BUS=${BDF#*:}; BUS=${BUS%%:*}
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

// receiptLine prints body as its receipt, with a uuid that is the device's own.
func receiptLine(body string) string {
	return `printf '[    2.1] noise\r\n\nPT-GPU-SCRUB %s\r\n' '` + strings.Replace(body, "0a1b2c3d-", "0a1b2c'$BUS'-", 1) + "'\n"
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
	waitGPU(t, "the scrub VM's user", func() bool {
		chUIDs.mu.Lock()
		defer chUIDs.mu.Unlock()
		for u, r := range chUIDs.recs {
			if r.Sandbox == "gpu-scrub-"+gpuA && r.PID > 0 {
				uid = u
			}
		}
		return uid != 0
	})
	if !g.canOpen("1", uid) || g.canOpen("1", uid+1) {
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

// Without the slice there is no scope, so nothing would cap the VM's memory or end
// it with no agent there: none is started, whenever the slice goes.
func TestGPUIsNotScrubbedWithoutAScope(t *testing.T) {
	for _, m := range []launchMode{{Reason: "systemd-run not on PATH"}, {SystemdRun: true, Reason: "pt-vms.slice not loaded"}} {
		t.Run(m.Reason, func(t *testing.T) {
			g := newScrubHost(t, receiptLine(goodScrub))
			setLaunchMode(m)
			g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
			startGPUs()
			waitGPU(t, "settled", func() bool { return gpuStateOf(gpuA) != "resetting" })
			if why := gpuReport()[0]["why"]; gpuStateOf(gpuA) != "quarantined" || !strings.Contains(why, "no scrub VM without a scope to limit its memory and time: "+m.Reason) {
				t.Fatalf("%s, why: %s", gpuStateOf(gpuA), why)
			}
			if ran := g.read("ran." + gpuA); ran != "" {
				t.Fatalf("a scrub VM was started without limits: %s", ran)
			}
			if argv := gpuScrubCmd("x", []string{"vm"}).Args; argv[0] != "systemd-run" {
				t.Fatalf("one started as the slice goes has no limits: %v", argv)
			}
		})
	}
}

// Two cards of one model differ in their uuid alone: a receipt that names another
// card than the device's, or another device's, clears nothing.
func TestGPUScrubReceiptIsForThisCard(t *testing.T) {
	const second = "0000:02:00.0"
	uuid := func(n int) string { return fmt.Sprintf(`"uuid":"GPU-00000000-0000-4000-8000-%012d"`, n) }
	receipt := func(n int) string {
		return receiptLine(strings.Replace(goodScrub, `"uuid":"GPU-0a1b2c3d-0000-4000-8000-000000000001"`, uuid(n), 1))
	}
	for name, tc := range map[string]struct{ vm, why string }{
		"its own again":  {receipt(1), ""},
		"another card's": {"if [ -e $G/again ]; then\n" + receipt(2) + "else\n" + receipt(1) + "fi\n", "this device was GPU-00000000-0000-4000-8000-000000000001"},
	} {
		t.Run(name, func(t *testing.T) {
			g := newScrubHost(t, tc.vm)
			g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
			startGPUs()
			waitGPU(t, "free", func() bool { return gpuStateOf(gpuA) == "free" })
			claim, _, err := claimGPUs("sbx_a", 1)
			g.must(err)
			g.must(os.WriteFile(g.root+"/again", nil, 0o644))
			releaseGPUs(claim)
			waitGPU(t, "settled", func() bool { return gpuStateOf(gpuA) != "resetting" })
			if why := gpuReport()[0]["why"]; (why == "") != (tc.why == "") || !strings.Contains(why, tc.why) {
				t.Fatalf("%s, why: %q, want %q", gpuStateOf(gpuA), why, tc.why)
			}
		})
	}
	t.Run("another device's", func(t *testing.T) {
		g := newScrubHost(t, receipt(1))
		g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
		g.device(second, "0x030200", "2", "vfio-pci", "flr")
		startGPUs()
		waitGPU(t, "settled", func() bool { return gpuStateOf(gpuA) != "resetting" && gpuStateOf(second) != "resetting" })
		if r := fmt.Sprint(gpuReport()); strings.Count(r, "state:free") != 1 || !strings.Contains(r, "000000000001, which is 0000:0") {
			t.Fatalf("one card's receipt let go of two devices: %s", r)
		}
	})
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
		{"cut short", line()[:80] + "\n", "unreadable receipt"},
		{"no end of line", strings.TrimRight(line(), "\r\n"), "the receipt is cut short"},
		{"no end of line but a return", strings.TrimRight(line(), "\n"), "the receipt is cut short"},
		{"no uuid in it", line("GPU-0a1b2c3d-0000-4000-8000-000000000001", ""), `uuid is ""`},
		{"half a uuid", line("-000000000001", ""), "uuid is "},
		{"more than a uuid", line("-000000000001", "-0000000000012"), "uuid is "},
		{"no time taken", line(`"ms":9000`, `"ms":0`), "it took 0 ms"},
		{"a failure without a reason", gpuScrubPrefix + `{"ok":false}` + "\n", "neither that it is ok nor why not"},
		{"another GPU's", line("10de:2330", "10de:2331"), `the receipt is for a "10de:2331"`},
		{"not all read back", line(`"verified":85358280704`, `"verified":85356183552`), "does not add up"},
		{"zeros not all there", line(`"zeroed":85358280704`, `"zeroed":85356183552`), "does not add up"},
		{"another version's", line(gpuScrubVersion, "0123456789abcdef"), `version "0123456789abcdef", this agent wants ` + gpuScrubVersion},
		{"nothing", line("85358280704", "0"), "does not add up"},
		{"more than there is", line(`"total":85899345920`, `"total":8589934592`), "does not add up"},
		// 1 GiB may be left out of any card, and 2 MiB more may not.
		{"1 GiB left", line("85358280704", "84825604096"), ""},
		{"more left", line("85358280704", "84823506944"), "only 80894 MiB cleared of 81920"},
		{"1.7 GiB left of 180 GiB", line("85899345920", "193273528320", "85362475008", "192736657408", "85358280704", "191448154112"), "only 182579 MiB cleared of 184320"},
		// All that was free, on a GPU with 8 GiB taken.
		{"much was not free", line("85358280704", "77309411328", "85362475008", "77309411328"), "only 73728 MiB cleared"},
	} {
		_, err := readGPUScrubReceipt(tc.console, "10de:2330")
		if (err == nil) != (tc.why == "") || err != nil && !strings.Contains(err.Error(), tc.why) {
			t.Errorf("%s: %v, want %q", tc.name, err, tc.why)
		}
	}
	// Each field left out, and each null.
	for _, field := range []string{"ok", "version", "device", "uuid", "total", "free", "scrubbed", "verified", "zeroed", "ms"} {
		for _, null := range []bool{false, true} {
			var fields map[string]any
			if err := json.Unmarshal([]byte(goodScrub), &fields); err != nil || fields[field] == nil {
				t.Fatalf("goodScrub has no %q (%v)", field, err)
			}
			delete(fields, field)
			if null {
				fields[field] = nil
			}
			body, _ := json.Marshal(fields)
			want := fmt.Sprintf("the receipt has no %q", field)
			if field == "ok" {
				want = "neither that it is ok"
			}
			if _, err := readGPUScrubReceipt(gpuScrubPrefix+string(body)+"\n", "10de:2330"); err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("without %q (null: %v): %v, want %q", field, null, err, want)
			}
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

// The image is the one built from this tree, by its own script's account.
func TestGPUScrubVersion(t *testing.T) {
	out, err := exec.Command("bash", "../../../../infra/gpu-scrub/build-image.sh", "--version").Output()
	if err != nil || strings.TrimSpace(string(out)) != gpuScrubVersion {
		t.Fatalf("infra/gpu-scrub is version %q (%v), gpuScrubVersion is %s: they change together", out, err, gpuScrubVersion)
	}
}

// A sandbox that takes all eight GPUs of a host the moment another lets go of
// them gets them: the claim outwaits their scrubs. Times are a sixtieth of the
// real ones, and each scrub takes most of what it may.
func TestEightGPUsAreHandedOverInOneClaim(t *testing.T) {
	g := newScrubHost(t, "sleep 0.85\n"+receiptLine(goodScrub))
	scrub, wait, poll := gpuScrubTimeout, gpuClaimWait, gpuPoll
	gpuScrubTimeout, gpuClaimWait, gpuPoll = scrub/60, wait/60, poll/10
	t.Cleanup(func() { gpuScrubTimeout, gpuClaimWait, gpuPoll = scrub, wait, poll })
	for i := 1; i <= 8; i++ {
		g.device(fmt.Sprintf("0000:%02x:00.0", i), "0x030200", fmt.Sprint(i), "vfio-pci", "flr")
	}
	startGPUs()
	for _, sandbox := range []string{"sbx_a", "sbx_b", "sbx_c"} { // the first waits for the resets at start
		t0 := time.Now()
		claim, got, err := claimGPUs(sandbox, 8)
		if err != nil || len(got) != 8 {
			t.Fatalf("%s after %s: %v %v", sandbox, time.Since(t0), got, err)
		}
		if d := time.Since(t0); d < 800*time.Millisecond {
			t.Fatalf("%s got GPUs after %s, before a scrub can be over", sandbox, d)
		}
		releaseGPUs(claim)
	}
	waitGPU(t, "all free", func() bool { return gpuCapacity() == 8 && strings.Count(fmt.Sprint(gpuReport()), "state:free") == 8 })
}

// What the control plane places on leaves room for a scrub VM on every GPU at
// once, each at its scope's ceiling.
func TestGPUScrubMemoryIsKeptFromSandboxes(t *testing.T) {
	g := newGPUTree(t)
	if n := gpuScrubReserveMb(); n != 0 {
		t.Fatalf("%d MiB kept on a host without GPUs", n)
	}
	for i := 1; i <= 8; i++ {
		g.device(fmt.Sprintf("0000:%02x:00.0", i), "0x030200", fmt.Sprint(i), "vfio-pci", "flr")
	}
	startGPUs()
	if n := gpuScrubReserveMb(); n != 8*2560 {
		t.Fatalf("%d MiB kept for 8 GPUs", n)
	}
	registered := make(chan map[string]any, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		select {
		case registered <- body:
		default:
		}
		http.Error(w, "enough", http.StatusBadRequest)
	}))
	defer srv.Close()
	prev := cpURL
	cpURL = srv.URL
	t.Cleanup(func() { cpURL = prev })
	_, _ = register()
	_, ram, _ := hostCapacity()
	if got := (<-registered)["ramTotalMb"]; got != float64(ram-8*2560) {
		t.Fatalf("registered %v MiB of %d", got, ram)
	}
	t.Setenv("PT_GPU_SCRUB_CMD", "/usr/local/sbin/x")
	if n := gpuScrubReserveMb(); n != 0 {
		t.Fatalf("%d MiB kept on a host that starts no scrub VM", n)
	}
}

// On a real host the VM is in a scope that ends it even with no agent there, and
// that no lookup of a sandbox's hypervisor matches.
func TestGPUScrubScope(t *testing.T) {
	snapshotLaunchState(t)
	t.Setenv("ADMIN_TOKEN", "must-not-reach-ch")
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	cmd := gpuScrubCmd("gpu-scrub-"+gpuA, []string{"/usr/bin/prlimit", "x"})
	argv := strings.Join(cmd.Args, " ")
	for _, want := range []string{"systemd-run --scope ", " --unit=pt-gpu-scrub-" + gpuA + "-", " --slice=pt-vms.slice ", " --property=MemoryMax=2560M ", " --property=RuntimeMaxSec=75 ", " -- /usr/bin/prlimit x"} {
		if !strings.Contains(argv, want) {
			t.Errorf("no %q in %s", want, argv)
		}
	}
	if strings.Count(argv, "Memory") != 1 {
		t.Errorf("more than one memory limit in %s", argv)
	}
	if strings.Contains(strings.Join(cmd.Env, " "), "must-not-reach-ch") {
		t.Error("the agent's credentials reach the scrub VM")
	}
}
