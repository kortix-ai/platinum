package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// withBurstRoot points dataRoot at a temp dir and forgets every burst after the test.
func withBurstRoot(t *testing.T) {
	t.Helper()
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() {
		vmCPUMax.Range(func(k, _ any) bool { vmCPUMax.Delete(k); return true })
		dataRoot = old
	})
}

func scopeProp(args []string, name string) string {
	for _, a := range args {
		if v, ok := strings.CutPrefix(a, "--property="+name+"="); ok {
			return v
		}
	}
	return ""
}

// The bound the feature is sold on: a burst VM is weighted as its charge (its
// share under contention) and capped at its threads (what it may take from idle cores).
func TestBurstScopeIsWeightedAsTheChargeAndCappedAtTheThreads(t *testing.T) {
	for _, tc := range []struct {
		cpu, cpuMax      int
		weight, quotaPct string
	}{
		{1, 4, "100", "400%"}, // the burst: a 1 vCPU sandbox with 4 threads
		{2, 8, "200", "800%"},
		{1, 1, "100", "100%"}, // no burst: as before
		{4, 2, "400", "400%"}, // threads below the charge never lower the cap
		{0, 0, "100", "100%"},
	} {
		args := vmScopeArgsCap("pt-vm-x-1", tc.cpu, tc.cpuMax, 2048)
		if w, q := scopeProp(args, "CPUWeight"), scopeProp(args, "CPUQuota"); w != tc.weight || q != tc.quotaPct {
			t.Errorf("cpu %d threads %d: CPUWeight=%s CPUQuota=%s, want %s and %s", tc.cpu, tc.cpuMax, w, q, tc.weight, tc.quotaPct)
		}
	}
	// vmScopeArgs (the launch self-test's) is the same builder at the VM's charge.
	if strings.Join(vmScopeArgs("u", 2, 512), " ") != strings.Join(vmScopeArgsCap("u", 2, 2, 512), " ") {
		t.Fatal("vmScopeArgs must be vmScopeArgsCap at the VM's charge")
	}
}

func TestBurstThreadsNeverExceedTheImageOrTheHostMaximum(t *testing.T) {
	for _, tc := range []struct{ cpu, cpuMax, image, want int }{
		{1, 4, 4, 4},
		{1, 4, 2, 2}, // an image with fewer vCPUs than asked: its vCPUs
		{1, 4, 1, 1}, // a plain capture: no burst whatever is asked
		{1, 4, 0, 1}, // an image whose vCPUs are unknown: no burst
		{1, 0, 4, 1}, // not asked (no grant, an older control plane): capped at the charge
		{1, 64, 64, burstMaxVcpus},
		{2, 2, 4, 2},
		{0, 4, 4, 0},
	} {
		if got := burstThreads(tc.cpu, tc.cpuMax, tc.image); got != tc.want {
			t.Errorf("burstThreads(%d, %d, %d) = %d, want %d", tc.cpu, tc.cpuMax, tc.image, got, tc.want)
		}
	}
}

// The scope a launch builds reads the record: a burst sandbox's systemd-run
// carries its threads as the quota and its charge as the weight.
func TestScopedCmdOfABurstVM(t *testing.T) {
	withBurstRoot(t)
	if got := setVMCPUMax("sbx_burst", 1, 4); got != 4 {
		t.Fatalf("setVMCPUMax = %d, want 4", got)
	}
	cmd := scopedCmd("sbx_burst", 1, 2048, []string{"/bin/true"})
	if w, q := scopeProp(cmd.Args, "CPUWeight"), scopeProp(cmd.Args, "CPUQuota"); w != "100" || q != "400%" {
		t.Fatalf("burst VM scope: CPUWeight=%s CPUQuota=%s, want 100 and 400%%", w, q)
	}
	other := scopedCmd("sbx_plain", 1, 2048, []string{"/bin/true"})
	if q := scopeProp(other.Args, "CPUQuota"); q != "100%" {
		t.Fatalf("another VM's quota %s, want 100%%", q)
	}
	// A native admission (chscope_native.go) gets the same cap.
	props, err := nativeVMScopeProperties("pt-vm-sbx_burst-1.scope", 1, 1, vmCPUMaxFor("sbx_burst", 1), 2048)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range props {
		if p.Name == "CPUQuotaPerSecUSec" && p.Value.Value() != uint64(4000000) {
			t.Fatalf("native quota %v, want 4 CPUs", p.Value.Value())
		}
		if p.Name == "CPUWeight" && p.Value.Value() != uint64(100) {
			t.Fatalf("native weight %v, want 100", p.Value.Value())
		}
	}
}

func TestBurstRecordIsRootsAndOutsideTheJail(t *testing.T) {
	withBurstRoot(t)
	setVMCPUMax("sbx_r", 1, 4)
	st, err := os.Stat(burstRecordDir())
	if err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("record dir: %v %v", st, err)
	}
	fst, err := os.Stat(burstRecordPath("sbx_r"))
	if err != nil || fst.Mode().Perm() != 0o600 {
		t.Fatalf("record file: %v %v", fst, err)
	}
	if strings.HasPrefix(burstRecordPath("sbx_r"), jailDirFor("sbx_r")) {
		t.Fatal("the record must not live in the jail the CH user owns")
	}
	if b, _ := os.ReadFile(burstRecordPath("sbx_r")); string(b) != "1 4\n" {
		t.Fatalf("record %q", b)
	}
	if stopMetaCPUMax("sbx_r", 1) != 4 || vmCPUMaxFor("sbx_r", 1) != 4 {
		t.Fatal("the stop meta and the scope must read the burst")
	}
	// Any later launch of the sandbox that does not burst clears it.
	if got := setVMCPUMax("sbx_r", 1, 0); got != 1 {
		t.Fatalf("clear: %d", got)
	}
	if _, err := os.Stat(burstRecordPath("sbx_r")); !os.IsNotExist(err) {
		t.Fatalf("record left after a launch without burst: %v", err)
	}
	if stopMetaCPUMax("sbx_r", 1) != 0 || vmCPUMaxFor("sbx_r", 1) != 1 {
		t.Fatal("a cleared VM must be capped at its charge")
	}
	// A bad id never names a file outside the record dir.
	if got := setVMCPUMax("../x", 1, 4); got != 1 {
		t.Fatalf("a bad id burst: %d", got)
	}
}

// A burst the agent could not find again after a restart must not happen.
func TestBurstWithoutARecordIsCappedAtTheCharge(t *testing.T) {
	withBurstRoot(t)
	// The record dir's place is a file: the record cannot be written.
	if err := os.WriteFile(burstRecordDir(), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := setVMCPUMax("sbx_nr", 1, 4); got != 1 {
		t.Fatalf("setVMCPUMax with no record = %d, want the charge 1", got)
	}
	if vmCPUMaxFor("sbx_nr", 1) != 1 {
		t.Fatal("no record, no burst")
	}
}

// After an agent restart CH reports a burst VM's threads; its record gives back
// its charge, so its heartbeat, next stop and resume count what it is billed for.
func TestAdoptedBurstVMKeepsItsCharge(t *testing.T) {
	withBurstRoot(t)
	setVMCPUMax("sbx_a", 1, 4)
	vmCPUMax.Delete("sbx_a") // a new agent process: only the record survives
	if got := adoptedCPU("sbx_a", 4); got != 1 {
		t.Fatalf("adopted charge %d, want 1", got)
	}
	if vmCPUMaxFor("sbx_a", 1) != 4 || stopMetaCPUMax("sbx_a", 1) != 4 {
		t.Fatal("the adopted VM must keep its burst")
	}
	// No record: CH's own count, as before.
	if got := adoptedCPU("sbx_none", 2); got != 2 {
		t.Fatalf("no record: %d, want 2", got)
	}
	// A record whose charge is above the VM's vCPUs does not describe it: dropped.
	setVMCPUMax("sbx_stale", 2, 4)
	if got := adoptedCPU("sbx_stale", 1); got != 1 {
		t.Fatalf("stale record: %d", got)
	}
	if _, err := os.Stat(burstRecordPath("sbx_stale")); !os.IsNotExist(err) {
		t.Fatal("a record that does not describe the VM must be dropped")
	}
	// A record that does not parse is not a charge.
	_ = os.WriteFile(burstRecordPath("sbx_bad"), []byte("0 4\n"), 0o600)
	if got := adoptedCPU("sbx_bad", 4); got != 4 {
		t.Fatalf("bad record: %d, want 4", got)
	}
	// Threads above what the VM has are cut to it.
	_ = os.WriteFile(burstRecordPath("sbx_more"), []byte("1 8\n"), 0o600)
	if adoptedCPU("sbx_more", 2) != 1 || vmCPUMaxFor("sbx_more", 1) != 2 {
		t.Fatal("an adopted VM's cap is never above its own vCPUs")
	}
}

func TestStopMetaCarriesTheBurstForTheResume(t *testing.T) {
	b, _ := json.Marshal(stopSnapMeta{Cpu: 1, RamMb: 2048, CpuMax: 4})
	if !strings.Contains(string(b), `"cpu_max":4`) {
		t.Fatalf("stop meta %s", b)
	}
	b, _ = json.Marshal(stopSnapMeta{Cpu: 1, RamMb: 2048})
	if strings.Contains(string(b), "cpu_max") {
		t.Fatalf("a VM without burst must write no cpu_max: %s", b)
	}
	if !strings.Contains(readSource(t, "pause.go"), "CpuMax: stopMetaCPUMax(sandboxID, v.cpu)") {
		t.Fatal("a memory stop must record the VM's burst")
	}
}

// Every launch path decides the burst BEFORE its scope can exist (a prelaunch
// admits the scope early), and the paths that boot at the charge clear it.
func TestBurstIsDecidedBeforeEveryLaunch(t *testing.T) {
	snap := readSource(t, "snapshot.go")
	clone := funcBody(t, snap, "func restoreCloneFrom(")
	set := strings.Index(clone, "restoreBurst(sandboxID, cpu, img.cpuMax, snapshotBootVcpus(cfgBytes))")
	if set < 0 || set > strings.Index(clone, "prelaunchRestoreCH(") || set > strings.Index(clone, "startCH(") {
		t.Fatal("restoreCloneFrom must set the burst from the payload and the image before its prelaunch and launch")
	}
	resume := funcBody(t, readSource(t, "pause.go"), "func loadAndResumeLocked(")
	set = strings.Index(resume, "restoreBurst(sandboxID, meta.Cpu, meta.CpuMax, snapshotDirBootVcpus(snapDir))")
	if set < 0 || set > strings.Index(resume, "prelaunchCH(") {
		t.Fatal("a resume must set the burst from its stop meta before its prelaunch")
	}
	rv := funcBody(t, snap, "func restoreVMWithSnapshotHeld(")
	if c := strings.Index(rv, "clearVMCPUMax(sandboxID)"); c < 0 || c > strings.Index(rv, "restoreVMLaunch.startCH(") {
		t.Fatal("a user snapshot restore runs at its own vCPUs: it must clear any burst before its launch")
	}
	main := readSource(t, "main.go")
	sv := funcBody(t, main, "func startVMAt(")
	set = strings.Index(sv, "bootCPU := setVMBurst(sandboxID, cpu, coldBurstFloor(burstAskFor(sandboxID), gpus, burstHostCPUs()))")
	if set < 0 || set > strings.Index(sv, "prelaunchCH(") || set > strings.Index(sv, "startCH(") {
		t.Fatal("a cold boot decides its burst (or clears an earlier one) before its prelaunch and launch")
	}
	for _, want := range []string{`"--cpus", gpuCPUsArg(chCPUsArg(bootCPU, liveBoot), gpus)`, "liveResizeBootFor(sandboxID, gpus, bootCPU, ramMb, rootVol)",
		"liveRange: liveResizeRangeOfBoot(bootCPU, ramMb, liveBoot)", "cpu: cpu, ramMb: ramMb, epoch: epoch"} {
		if !strings.Contains(sv, want) {
			t.Fatalf("startVMAt must boot bootCPU vCPUs and record the charge: missing %q", want)
		}
	}
	cr := main[strings.Index(main, `case "sandbox.create":`):]
	cr = cr[:strings.Index(cr, "\tcase \"")]
	if !strings.Contains(cr, "noteBurstAsk(p.SandboxID, p.CpuMax)") || !strings.Contains(cr, "defer noteBurstAsk(p.SandboxID, 0)") {
		t.Fatal("sandbox.create must hand its cpuMax to its own cold boot, and only to it")
	}
	rb := main[strings.Index(main, `case "sandbox.resize_boot":`):]
	rb = rb[:strings.Index(rb, "\tcase \"")]
	if !strings.Contains(rb, "noteBurstAsk(p.SandboxID, p.CpuMax)") || !strings.Contains(rb, "defer noteBurstAsk(p.SandboxID, 0)") {
		t.Fatal("a resize's restart must boot the burst it is sent")
	}
	pz := readSource(t, "pause.go")
	if !strings.Contains(pz, "CpuMax: stopMetaCPUMax(sandboxID, cpu), Gpus: v.gpus, Cid: v.vsockCid, DiskOnly: true") ||
		!strings.Contains(pz, "noteBurstAsk(sandboxID, meta.CpuMax)") {
		t.Fatal("a disk-only stop keeps the burst floor and its start boots it")
	}
	if !strings.Contains(main, "cpu:   adoptedCPU(sandboxID, info.Config.Cpus.BootVcpus)") {
		t.Fatal("an adopted VM must be recorded at its charge")
	}
	if !strings.Contains(main, "clearVMCPUMax(p.SandboxID) // its burst record") {
		t.Fatal("sandbox.delete must drop the burst record")
	}
	if !strings.Contains(funcBody(t, readSource(t, "memclone.go"), "func pinStopImage("), "cpuMax: meta.CpuMax") {
		t.Fatal("a memory clone of a stopped burst VM must carry its threads")
	}
}

func TestMemoryCloneOfABurstVMKeepsItsThreads(t *testing.T) {
	withMemcloneRoot(t)
	stoppedSource(t, "sbx_bsrc", stopSnapMeta{IP: "10.0.0.9", Mac: "02:00:0a:00:00:19", Cpu: 1, RamMb: 2048, CpuMax: 4})
	img, meta, err := pinStopImage("sbx_bsrc", "sbx_bchild")
	if err != nil {
		t.Fatal(err)
	}
	if img.cpuMax != 4 || meta.Cpu != 1 {
		t.Fatalf("image cpuMax %d charge %d, want 4 and 1", img.cpuMax, meta.Cpu)
	}
}

// burstRig is a live resize rig for a burst VM: charged `charge`, its guest
// booted with `boot` vCPUs (headroom to `maxV`), its record on disk.
func burstRig(t *testing.T, id string, charge, boot, maxV int, after string) *liveResizeRig {
	t.Helper()
	withBurstRoot(t)
	r := newLiveResizeRig(t, id, chInfoJSON("Running", boot, maxV, 2048, 0, 0, 2048), after)
	vmsMu.Lock()
	vms[id].cpu = charge
	vmsMu.Unlock()
	setVMCPUMax(id, charge, boot)
	return r
}

func propsOf(r *liveResizeRig, i int) string {
	if i >= len(r.props) {
		return ""
	}
	return strings.Join(r.props[i][1:], " ")
}

// A burst VM resized below its threads keeps every vCPU: only its weight (its
// charge) moves, and what lands is the asked charge, never its threads.
func TestResizeLiveOfABurstVMKeepsItsVcpus(t *testing.T) {
	id := "sbx_lr_burst_keep"
	r := burstRig(t, id, 1, 4, 16, "")
	r.guest = []*liveGuestCompute{{CPUsOnline: 4, CPUsPresent: 4}}
	res, err := resizeSandboxLive(id, 2, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if c := r.calls(t); len(c) != 0 {
		t.Fatalf("a charge within the threads hot-plugged: %q", c)
	}
	if got := propsOf(r, 0); !strings.HasPrefix(got, "CPUWeight=200 CPUQuota=400%") {
		t.Fatalf("raised scope %q, want weight 200 (the new charge) and quota 400%% (the threads)", got)
	}
	if res["cpu"] != 2 || res["partial"] != false {
		t.Fatalf("result %v: the landed size is the charge", res)
	}
	vmsMu.Lock()
	charge := vms[id].cpu
	vmsMu.Unlock()
	if charge != 2 || vmCPUMaxFor(id, 2) != 4 {
		t.Fatalf("entry charge %d threads %d, want 2 and 4", charge, vmCPUMaxFor(id, 2))
	}
	// And back down to 1: still 4 vCPUs, weight 100.
	res, err = resizeSandboxLive(id, 1, 2048)
	if err != nil || res["cpu"] != 1 {
		t.Fatalf("shrink: %v %v", res, err)
	}
	if c := r.calls(t); len(c) != 0 {
		t.Fatalf("a shrink of the charge ejected vCPUs: %q", c)
	}
	if got := propsOf(r, len(r.props)-1); got != "CPUWeight=100 CPUQuota=400%" {
		t.Fatalf("after the shrink the scope is %q, want weight 100 quota 400%%", got)
	}
}

// Past its threads a burst VM grows like any VM, and stops bursting there.
func TestResizeLiveOfABurstVMPastItsThreads(t *testing.T) {
	id := "sbx_lr_burst_grow"
	r := burstRig(t, id, 1, 4, 16, chInfoJSON("Running", 8, 16, 2048, 0, 0, 2048))
	r.guest = []*liveGuestCompute{{CPUsOnline: 4, CPUsPresent: 4}, {CPUsOnline: 8, CPUsPresent: 8, Onlined: []int{4, 5, 6, 7}}}
	res, err := resizeSandboxLive(id, 8, 2048)
	if err != nil {
		t.Fatal(err)
	}
	if c := r.calls(t); len(c) != 1 || c[0] != "resize --cpus 8" {
		t.Fatalf("ch-remote calls %q, want one grow to 8", c)
	}
	if res["cpu"] != 8 || res["partial"] != false {
		t.Fatalf("result %v", res)
	}
	if vmCPUMaxFor(id, 8) != 8 || stopMetaCPUMax(id, 8) != 4 {
		t.Fatal("past its floor the VM runs its charge, and keeps the floor for a later resize down")
	}
}

// The floor outlives a charge at or past it: 1 -> 4 -> 1 keeps 4 vCPUs, and
// 1 -> 6 -> 2 ejects only down to the floor.
func TestResizeLiveBurstFloorSurvivesAResizeToIt(t *testing.T) {
	id := "sbx_lr_burst_floor"
	r := burstRig(t, id, 1, 4, 16, "")
	r.guest = []*liveGuestCompute{{CPUsOnline: 4, CPUsPresent: 4}}
	for _, c := range []int{4, 1} {
		res, err := resizeSandboxLive(id, c, 2048)
		if err != nil || res["cpu"] != c {
			t.Fatalf("resize to %d: %v %v", c, res, err)
		}
	}
	if c := r.calls(t); len(c) != 0 {
		t.Fatalf("1 -> 4 -> 1 touched the vCPUs: %q", c)
	}
	if got := propsOf(r, len(r.props)-1); got != "CPUWeight=100 CPUQuota=400%" {
		t.Fatalf("back at 1 the scope is %q, want weight 100 quota 400%%", got)
	}
	if vmCPUMaxFor(id, 1) != 4 || stopMetaCPUMax(id, 1) != 4 {
		t.Fatal("the floor must survive a resize to it")
	}

	id2 := "sbx_lr_burst_floor2"
	r2 := burstRig(t, id2, 1, 4, 16, chInfoJSON("Running", 6, 16, 2048, 0, 0, 2048))
	r2.guest = []*liveGuestCompute{{CPUsOnline: 4, CPUsPresent: 4}, {CPUsOnline: 6, CPUsPresent: 6}}
	if res, err := resizeSandboxLive(id2, 6, 2048); err != nil || res["cpu"] != 6 {
		t.Fatalf("grow to 6: %v %v", res, err)
	}
	_ = os.WriteFile(filepath.Join(r2.dir, "info.json"), []byte(chInfoJSON("Running", 6, 16, 2048, 0, 0, 2048)), 0o644)
	_ = os.WriteFile(filepath.Join(r2.dir, "after.json"), []byte(chInfoJSON("Running", 4, 16, 2048, 0, 0, 2048)), 0o644)
	r2.guest = []*liveGuestCompute{{CPUsOnline: 6, CPUsPresent: 6}, {CPUsOnline: 4, CPUsPresent: 4}}
	res, err := resizeSandboxLive(id2, 2, 2048)
	if err != nil || res["cpu"] != 2 {
		t.Fatalf("shrink to 2: %v %v", res, err)
	}
	if c := r2.calls(t); len(c) != 2 || c[0] != "resize --cpus 6" || c[1] != "resize --cpus 4" {
		t.Fatalf("ch-remote calls %q, want a grow to 6 and an eject only down to the floor 4", c)
	}
}

// A grow past the threads that stops short lands what is online, which the
// control plane clamps between the old and the asked size.
func TestBurstLanded(t *testing.T) {
	for _, tc := range []struct {
		online, cpu, threads, burst int
		planCPU                     bool
		want                        int
	}{
		{4, 2, 4, 4, false, 2}, // within the floor: the charge
		{4, 1, 4, 4, false, 1},
		{3, 1, 4, 4, false, 1}, // the guest holds a vCPU offline: no vCPU changed, still the charge
		{6, 8, 8, 4, true, 6},  // grow past the floor, 6 of 8 online
		{8, 8, 8, 4, true, 8},
		{3, 2, 2, 0, true, 3}, // not a burst VM: what is online, as before
	} {
		if got := burstLanded(tc.online, tc.cpu, tc.threads, tc.burst, tc.planCPU); got != tc.want {
			t.Errorf("burstLanded(%+v) = %d, want %d", tc, got, tc.want)
		}
	}
}

// A create's cold boot takes the burst it asked for: at most 8 and the host's
// CPUs, never with GPUs, never above the charge's own size.
func TestColdBurstFloor(t *testing.T) {
	withBurstRoot(t)
	for _, tc := range []struct{ cpu, ask, gpus, host, floor, boot int }{
		{1, 4, 0, 16, 4, 4},
		{1, 4, 0, 2, 2, 2},
		{1, 64, 0, 128, burstMaxVcpus, burstMaxVcpus},
		{1, 4, 1, 16, 0, 1}, // GPUs: never
		{1, 0, 0, 16, 0, 1}, // no ask: the charge, no floor
		{8, 4, 0, 16, 4, 8}, // a disk-only start charged past its floor keeps the floor
	} {
		f := coldBurstFloor(tc.ask, tc.gpus, tc.host)
		if f != tc.floor {
			t.Errorf("coldBurstFloor(%d, %d, %d) = %d, want %d", tc.ask, tc.gpus, tc.host, f, tc.floor)
		}
		if got := setVMBurst("sbx_cold", tc.cpu, f); got != tc.boot {
			t.Errorf("cpu %d floor %d boots %d, want %d", tc.cpu, f, got, tc.boot)
		}
		if burstFloorFor("sbx_cold") != tc.floor {
			t.Errorf("cpu %d: recorded floor %d, want %d", tc.cpu, burstFloorFor("sbx_cold"), tc.floor)
		}
	}
}

// A template's burst captures hold its image: dropping the capture drops them,
// and nothing else that merely starts with its name.
func TestBurstCaptureNames(t *testing.T) {
	root := t.TempDir()
	for _, d := range []string{"stateful-tpl_x", "stateful-tpl_x-vcpu4", "stateful-tpl_x-vcpu8", "stateful-tpl_xy-vcpu4",
		"stateful-tpl_x-vcpu", "stateful-tpl_x-vcpu4x", "stateful-tpl_x-vcpu-1",
		// Burst RAM (sandboxBurstRamMb): alone, and with burst vCPUs in one image.
		"stateful-tpl_x-ram16384", "stateful-tpl_x-vcpu8-ram16384", "stateful-tpl_xy-ram16384",
		"stateful-tpl_x-ram", "stateful-tpl_x-ram16g", "stateful-tpl_x-vcpu8-ram", "stateful-tpl_x-vcpu8-ram16384-x",
		"stateful-tpl_x-ram16384-vcpu8", "stateful-tpl_x-other"} {
		_ = os.MkdirAll(filepath.Join(root, d), 0o755)
	}
	_ = os.WriteFile(filepath.Join(root, "stateful-tpl_x-vcpu2"), []byte("a file"), 0o644)
	got := burstCaptureNames(root, "stateful-tpl_x")
	if strings.Join(got, " ") != "stateful-tpl_x-ram16384 stateful-tpl_x-vcpu4 stateful-tpl_x-vcpu8 stateful-tpl_x-vcpu8-ram16384" {
		t.Fatalf("burst captures %q", got)
	}
	if burstCaptureNames(filepath.Join(root, "none"), "stateful-tpl_x") != nil {
		t.Fatal("no dir, no names")
	}
	if !strings.Contains(readSource(t, "main.go"), "burstCaptureNames(filepath.Join(dataRoot, \"snapshot-templates\"), p.Name)") {
		t.Fatal("template.drop_snapshot must drop the capture's burst captures with it")
	}
	if !strings.Contains(readSource(t, "main.go"), "\"cpuBurstV\": cpuBurstWireVersion,") {
		t.Fatal("register must advertise cpuBurstV")
	}
}

func TestSnapshotBootVcpus(t *testing.T) {
	if snapshotBootVcpus([]byte(`{"cpus":{"boot_vcpus":4,"max_vcpus":4}}`)) != 4 {
		t.Fatal("boot_vcpus")
	}
	if snapshotBootVcpus([]byte(`not json`)) != 0 || snapshotBootVcpus([]byte(`{}`)) != 0 {
		t.Fatal("unknown must read 0 (no burst)")
	}
	d := t.TempDir()
	_ = os.WriteFile(filepath.Join(d, "config.json"), []byte(`{"cpus":{"boot_vcpus":2}}`), 0o644)
	if snapshotDirBootVcpus(d) != 2 || snapshotDirBootVcpus(filepath.Join(d, "none")) != 0 {
		t.Fatal("snapshotDirBootVcpus")
	}
}
