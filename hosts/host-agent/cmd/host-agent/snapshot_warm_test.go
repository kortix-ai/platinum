package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/egresspolicy"
)

// warmRig is a host with one disk-only user snapshot and a hypervisor faked
// through warmOps: the capture's every step is recorded, and any one can fail.
type warmRig struct {
	t       *testing.T
	src     string // the source sandbox
	snap    string // its snapshot
	snapDir string
	mu      sync.Mutex
	calls   []string
	fail    string        // the step that fails
	stopped []string      // builders stopped
	booted  string        // the rootfs path the builder was booted from
	ready   chan struct{} // non-nil: the builder's agent answers once it is closed
}

func newWarmRig(t *testing.T) *warmRig {
	t.Helper()
	oldRoot, oldOps, oldFlag, oldAny := dataRoot, warmOps, snapshotWarmCapture.Load(), snapshotWarmCaptureAny.Load()
	oldWait, oldRestore := warmRestoreWait, warmRestoreFn
	dataRoot = t.TempDir()
	vmsMu.Lock()
	oldVMs := vms
	vms = map[string]*vmEntry{}
	vmsMu.Unlock()
	ipMu.Lock()
	oldUsed, oldClaims, oldStop := usedIPs, templateIPClaims, stopClaims
	usedIPs, templateIPClaims, stopClaims = map[int]bool{}, map[int]bool{}, map[int]map[string]struct{}{}
	ipMu.Unlock()
	oldQuiesce := warmQuiesceWait
	// A capture skips a nearly full data disk: the rig's disk is half used,
	// whatever the machine's temp filesystem holds.
	oldDisk, oldHold := dataDiskUsage, warmBeforeHold
	dataDiskUsage = func() (int, bool) { return 50, true }
	t.Cleanup(func() {
		// A capture that is still ending reads what is put back below.
		warmQuiesceWait = oldQuiesce
		quiesceWarm(dataRoot)()
		dataDiskUsage, warmBeforeHold = oldDisk, oldHold
		dataRoot, warmOps = oldRoot, oldOps
		snapshotWarmCapture.Store(oldFlag)
		snapshotWarmCaptureAny.Store(oldAny)
		warmRestoreWait, warmRestoreFn = oldWait, oldRestore
		vmsMu.Lock()
		vms = oldVMs
		vmsMu.Unlock()
		ipMu.Lock()
		usedIPs, templateIPClaims, stopClaims = oldUsed, oldClaims, oldStop
		warmBuilderHolds = false
		ipMu.Unlock()
	})
	// On, as a capture finds it once it has the slot; a test of the flag sets it.
	snapshotWarmCapture.Store(true)
	snapshotWarmCaptureAny.Store(false)
	r := &warmRig{t: t, src: "sbx_WARMSRC", snap: "snap_WARM1"}
	r.snapDir = filepath.Join(dataRoot, "snapshots", r.src, r.snap)
	if err := os.MkdirAll(r.snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	r.write(filepath.Join(r.snapDir, "snap-meta.json"), `{"diskOnly":true,"cpu":1,"ramMb":512}`)
	r.write(filepath.Join(r.snapDir, "rootfs.ext4"), "marker-before\n")
	warmOps.sourceKernel = func(string) (string, error) { return "/k/vmlinux", nil }
	warmOps.memAvailable = func() int64 { return 64 << 30 }
	warmOps.boot = r.boot
	warmOps.ready = func(id string, _ time.Duration) bool {
		r.call("ready")
		if r.ready != nil {
			<-r.ready
		}
		if r.fail == "died" {
			// The builder's CH died while booting: releaseDeadVM untracked it and
			// gave its address back; its jail is still on disk.
			vmsMu.Lock()
			v := vms[id]
			delete(vms, id)
			vmsMu.Unlock()
			if v != nil {
				if idx, ok := ipIndexOf(v.ip); ok {
					releaseIP(idx)
				}
			}
			return false
		}
		return r.fail != "ready"
	}
	warmOps.freeze = func(string) (stopQuiesce, error) {
		r.call("freeze")
		switch r.fail {
		case "freeze":
			return stopQuiesceRefused, errors.New("freeze timed out")
		case "freeze-unsupported":
			return stopQuiesceUnsupported, errors.New("unknown op fs_freeze")
		}
		return stopQuiesceFrozen, nil
	}
	warmOps.thaw = func(string) error { r.call("thaw"); return nil }
	warmOps.ch = r.ch
	warmOps.reflink = func(_, src, dst string) error {
		r.call("reflink")
		if r.fail == "reflink" {
			return errors.New("reflink refused")
		}
		return copyFile(src, dst)
	}
	warmOps.punch = func(string, string) { r.call("punch") }
	warmOps.stop = func(id string) {
		r.call("stop")
		vmsMu.Lock()
		v := vms[id]
		delete(vms, id)
		vmsMu.Unlock()
		if v != nil {
			_ = os.RemoveAll(v.jailDir)
			if idx, ok := ipIndexOf(v.ip); ok {
				releaseIP(idx)
			}
		}
		r.mu.Lock()
		r.stopped = append(r.stopped, id)
		r.mu.Unlock()
	}
	return r
}

func (r *warmRig) write(p, body string) {
	r.t.Helper()
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		r.t.Fatal(err)
	}
}

func (r *warmRig) call(step string) {
	r.mu.Lock()
	r.calls = append(r.calls, step)
	r.mu.Unlock()
}

func (r *warmRig) steps() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return strings.Join(r.calls, ",")
}

// boot is startVMAt as the capture sees it: a jail with a copy of the disk it
// was given, an entry in vms[] on the address it was handed.
func (r *warmRig) boot(id string, cpu, ramMb int, kernel, rootfs string, cid uint32, ipIdx int, egress *egresspolicy.Wire) (string, error) {
	r.call("boot")
	r.mu.Lock()
	r.booted = rootfs
	r.mu.Unlock()
	if r.fail == "boot" {
		return "", errors.New("ch start: exit 1")
	}
	if egress == nil {
		return "", errors.New("a builder must boot with an egress policy")
	}
	if pol, err := egresspolicy.Parse(*egress); err != nil || pol.Unrestricted() {
		return "", fmt.Errorf("a builder must boot with egress denied (%v)", err)
	}
	if cpu != 1 || ramMb != 512 || kernel != "/k/vmlinux" {
		return "", fmt.Errorf("builder shape cpu=%d ram=%d kernel=%s", cpu, ramMb, kernel)
	}
	jail := filepath.Join(dataRoot, "vms", id)
	if err := os.MkdirAll(jail, 0o755); err != nil {
		return "", err
	}
	if err := copyFile(rootfs, filepath.Join(jail, "rootfs.ext4")); err != nil {
		return "", err
	}
	// What the builder's own boot writes lands on ITS disk only.
	f, _ := os.OpenFile(filepath.Join(jail, "rootfs.ext4"), os.O_APPEND|os.O_WRONLY, 0)
	_, _ = f.WriteString("journal-replayed-at-boot\n")
	f.Close()
	ip := encodeIP(ipIdx)
	vmsMu.Lock()
	vms[id] = &vmEntry{jailDir: jail, apiSock: filepath.Join(jail, "api.sock"), ip: ip, mac: guestMAC(ipIdx), cpu: cpu, ramMb: ramMb}
	vmsMu.Unlock()
	return ip, nil
}

func (r *warmRig) ch(_ string, _ time.Duration, args ...string) ([]byte, error) {
	r.call(args[0])
	if r.fail == args[0] {
		return []byte("Error: InvalidStateTransition"), errors.New("exit status 1")
	}
	if args[0] == "snapshot" {
		dir := strings.TrimPrefix(args[1], "file://")
		for name, body := range map[string]string{
			"config.json": `{"net":[{"mac":"x"}],"disks":[{"path":"/jail/rootfs.ext4"}]}`, "state.json": "{}", "memory-ranges": "guest memory",
		} {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
				return nil, err
			}
		}
	}
	return nil, nil
}

func copyFile(src, dst string) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, b, 0o644)
}

func (r *warmRig) capture() (string, error) {
	return runWarmCapture(context.Background(), r.snapDir, "/k/vmlinux", 0, nil)
}

func TestWarmCaptureBootsTheSnapshotsDiskFreezesPausesSnapshotsAndPublishes(t *testing.T) {
	r := newWarmRig(t)
	// The source keeps running and writes after its snapshot: never the image's.
	srcJail := filepath.Join(dataRoot, "vms", r.src)
	_ = os.MkdirAll(srcJail, 0o755)
	r.write(filepath.Join(srcJail, "rootfs.ext4"), "marker-before\nmarker-after\n")

	res, err := r.capture()
	if err != nil {
		t.Fatalf("capture: %v", err)
	}
	if got, want := r.steps(), "boot,ready,freeze,pause,snapshot,reflink,punch,stop"; got != want {
		t.Fatalf("capture steps %q, want %q", got, want)
	}
	if r.booted != filepath.Join(r.snapDir, "rootfs.ext4") {
		t.Fatalf("the builder booted %s, not the snapshot's own disk", r.booted)
	}
	warm := filepath.Join(r.snapDir, warmDirName)
	disk, err := os.ReadFile(filepath.Join(warm, "rootfs.ext4"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(disk), "marker-before") || strings.Contains(string(disk), "marker-after") {
		t.Fatalf("warm disk %q: must hold what the snapshot held and nothing the source wrote after it", disk)
	}
	if string(disk) != "marker-before\njournal-replayed-at-boot\n" {
		t.Fatalf("warm disk %q: must be the builder's disk as its frozen memory knows it", disk)
	}
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs.ext4", warmMetaName, warmDurableName} {
		if !exists(filepath.Join(warm, f)) {
			t.Fatalf("warm/%s missing", f)
		}
	}
	if exists(filepath.Join(r.snapDir, warmPartialName)) {
		t.Fatal("warm.partial left behind")
	}
	var m warmMeta
	b, _ := os.ReadFile(filepath.Join(warm, warmMetaName))
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	if m.V != warmMetaVersion || !m.FsFrozen || m.Cpu != 1 || m.RamMb != 512 || m.Kernel != "/k/vmlinux" ||
		m.GuestIP != encodeIP(warmBuilderIPIdx()) || m.GuestMac != guestMAC(warmBuilderIPIdx()) || m.HostBoot != hostBootID() {
		t.Fatalf("warm meta %+v", m)
	}
	// The snapshot itself is untouched.
	if b, _ := os.ReadFile(filepath.Join(r.snapDir, "rootfs.ext4")); string(b) != "marker-before\n" {
		t.Fatalf("the snapshot's own disk changed: %q", b)
	}
	ipMu.Lock()
	held := usedIPs[warmBuilderIPIdx()] || warmBuilderHolds
	ipMu.Unlock()
	if held {
		t.Fatal("the builder's address is still reserved after its kill")
	}
	if _, ok := liveResizeOptOut.Load(r.stopped[0]); ok {
		t.Fatal("the builder's live-resize opt-out outlived it")
	}
	if !strings.Contains(res, "boot=") || !strings.Contains(res, "snap=") {
		t.Fatalf("timing line %q", res)
	}
}

func TestWarmCaptureFailureLeavesTheSnapshotAsItWas(t *testing.T) {
	for _, step := range []string{"boot", "ready", "died", "freeze", "freeze-unsupported", "pause", "snapshot", "reflink"} {
		t.Run(step, func(t *testing.T) {
			r := newWarmRig(t)
			r.fail = step
			before, _ := os.ReadDir(r.snapDir)
			if _, err := r.capture(); err == nil {
				t.Fatal("capture passed with a failed step")
			}
			after, _ := os.ReadDir(r.snapDir)
			if len(before) != len(after) {
				t.Fatalf("snapshot dir changed: %d entries before, %d after", len(before), len(after))
			}
			if exists(filepath.Join(r.snapDir, warmDirName)) || exists(filepath.Join(r.snapDir, warmPartialName)) {
				t.Fatal("a failed capture left an image")
			}
			if b, _ := os.ReadFile(filepath.Join(r.snapDir, "rootfs.ext4")); string(b) != "marker-before\n" {
				t.Fatalf("the snapshot's disk changed: %q", b)
			}
			vmsMu.Lock()
			n := len(vms)
			vmsMu.Unlock()
			if n != 0 {
				t.Fatal("the builder outlived its failed capture")
			}
			jails, _ := filepath.Glob(filepath.Join(dataRoot, "vms", warmBuilderPrefix+"*"))
			if len(jails) != 0 {
				t.Fatalf("builder jail left: %v", jails)
			}
			ipMu.Lock()
			held := usedIPs[warmBuilderIPIdx()] || warmBuilderHolds
			ipMu.Unlock()
			if held {
				t.Fatal("the builder's address stayed reserved")
			}
			if step == "freeze" && !strings.Contains(r.steps(), "thaw") {
				t.Fatal("a refused freeze was not thawed")
			}
			if p := strings.Index(r.steps(), "pause"); p >= 0 && strings.Index(r.steps(), "freeze") > p {
				t.Fatal("paused before the freeze")
			}
			if strings.HasPrefix(step, "freeze") && strings.Contains(r.steps(), "pause") {
				t.Fatal("paused a guest whose root fs is not frozen")
			}
		})
	}
}

func TestWarmCaptureSkipsWhatItIsNotFor(t *testing.T) {
	r := newWarmRig(t)
	r.write(filepath.Join(r.snapDir, "snap-meta.json"), fmt.Sprintf(`{"diskOnly":true,"cpu":2,"ramMb":%d}`, warmCaptureMaxRamMb+1))
	if _, err := r.capture(); !errors.Is(err, errWarmSkip) {
		t.Fatalf("a guest above the RAM cap: %v", err)
	}
	r.write(filepath.Join(r.snapDir, "snap-meta.json"), `{"cpu":1,"ramMb":512}`)
	if _, err := r.capture(); !errors.Is(err, errWarmSkip) {
		t.Fatalf("a memory snapshot: %v", err)
	}
	r.write(filepath.Join(r.snapDir, "snap-meta.json"), `{"diskOnly":true,"cpu":1,"ramMb":512}`)
	warmOps.memAvailable = func() int64 { return 1 << 30 }
	if _, err := r.capture(); !errors.Is(err, errWarmSkip) {
		t.Fatalf("too little free memory: %v", err)
	}
	if r.steps() != "" {
		t.Fatalf("a skipped capture booted: %s", r.steps())
	}
}

func TestWarmBuilderAddressIsReservedOnlyWhenNothingHoldsIt(t *testing.T) {
	newWarmRig(t)
	idx := warmBuilderIPIdx()
	if lo := idx & 0xff; lo == 0 || lo == 255 || idx < ipSliceMin || idx > ipSliceMax {
		t.Fatalf("builder index %d outside the window or on a .0/.255", idx)
	}
	// Anything else's reservation: a sandbox placed there before the claim, one
	// whose create has not reached vms[] yet, a VM whose kill did not land.
	ipMu.Lock()
	usedIPs[idx] = true
	ipMu.Unlock()
	if _, err := reserveWarmBuilderIP(); err == nil {
		t.Fatal("took an address something else has reserved")
	}
	ipMu.Lock()
	delete(usedIPs, idx)
	stopClaims[idx] = map[string]struct{}{"sbx_STOPPED": {}}
	ipMu.Unlock()
	if _, err := reserveWarmBuilderIP(); err == nil {
		t.Fatal("reserved an address a stopped sandbox claims")
	}
	ipMu.Lock()
	delete(stopClaims, idx)
	ipMu.Unlock()
	got, err := reserveWarmBuilderIP()
	if err != nil || got != idx || !warmBuilderHolds {
		t.Fatalf("a free address: %d %v holds=%v", got, err, warmBuilderHolds)
	}
	if !warmBakedAddressFree(encodeIP(idx)) {
		t.Fatal("a warm restore refused an address only a builder holds")
	}
	releaseWarmBuilderIP(idx, true)
	// A builder a restarted agent killed: its reservation (reserveIPsFromLiveCH
	// saw its CH) is given back by the startup sweep, unless a VM holds it.
	ipMu.Lock()
	usedIPs[idx] = true
	ipMu.Unlock()
	if warmBakedAddressFree(encodeIP(idx)) {
		t.Fatal("a warm restore would wake on an address something else has reserved")
	}
	_ = os.MkdirAll(filepath.Join(dataRoot, "vms", warmBuilderPrefix+"0000dead"), 0o755)
	vmsMu.Lock()
	vms["sbx_HOLDER"] = &vmEntry{ip: encodeIP(idx)}
	vmsMu.Unlock()
	sweepWarmLeftovers()
	if _, err := reserveWarmBuilderIP(); err == nil {
		t.Fatal("the sweep gave back an address a sandbox holds")
	}
	vmsMu.Lock()
	delete(vms, "sbx_HOLDER")
	vmsMu.Unlock()
	_ = os.MkdirAll(filepath.Join(dataRoot, "vms", warmBuilderPrefix+"0000dead"), 0o755)
	sweepWarmLeftovers()
	if got, err := reserveWarmBuilderIP(); err != nil || got != idx {
		t.Fatalf("after the sweep of a dead builder: %d %v", got, err)
	}
}

func TestWarmCaptureRechecksTheFlagAndPerVMUIDsWithTheSlot(t *testing.T) {
	r := newWarmRig(t)
	snapshotWarmCapture.Store(false)
	if _, err := r.capture(); !errors.Is(err, errWarmSkip) {
		t.Fatalf("a capture whose flag went off while it queued: %v", err)
	}
	snapshotWarmCapture.Store(true)
	t.Setenv(chUIDPerVMEnv, "1")
	if _, err := r.capture(); !errors.Is(err, errWarmSkip) {
		t.Fatalf("a capture on a per-VM uid host: %v", err)
	}
	r.publishWarm(warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux", FsFrozen: true,
		GuestIP: encodeIP(warmBuilderIPIdx()), GuestMac: guestMAC(warmBuilderIPIdx())})
	if _, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); used || !strings.Contains(why, "PT_CH_UID_PER_VM") {
		t.Fatalf("a warm restore on a per-VM uid host: used=%v why=%q", used, why)
	}
	if r.steps() != "" {
		t.Fatalf("a skipped capture booted: %s", r.steps())
	}
}

func TestSweepWarmLeftoversRetiresUnsyncedImagesOfAnEarlierHostBoot(t *testing.T) {
	r := newWarmRig(t)
	if hostBootID() == "" {
		t.Skip("no /proc/sys/kernel/random/boot_id here")
	}
	mk := func(snap, boot string, durable bool) string {
		dir := filepath.Join(dataRoot, "snapshots", r.src, snap, warmDirName)
		_ = os.MkdirAll(dir, 0o755)
		b, _ := json.Marshal(warmMeta{V: warmMetaVersion, HostBoot: boot})
		r.write(filepath.Join(dir, warmMetaName), string(b))
		if durable {
			r.write(filepath.Join(dir, warmDurableName), "")
		}
		return dir
	}
	retired := mk("snap_A", "an-earlier-boot", false)
	durable := mk("snap_B", "an-earlier-boot", true)
	current := mk("snap_C", hostBootID(), false)
	sweepWarmLeftovers()
	if exists(retired) {
		t.Fatal("an unsynced image of an earlier host boot stayed: no create would use it, no capture replace it")
	}
	if !exists(durable) || !exists(current) {
		t.Fatal("the sweep removed an image a create may use")
	}
}

func TestQuiesceRemovesAgainWhatACaptureWroteAfterItsWait(t *testing.T) {
	r := newWarmRig(t)
	warmQuiesceWait = 50 * time.Millisecond
	_, cancel := context.WithCancel(context.Background())
	run := newWarmRun(cancel)
	warmMu.Lock()
	warmRuns[r.snapDir] = run
	warmMu.Unlock()
	done := quiesceWarm(r.snapDir) // the capture ignores its cancel past the wait
	if err := os.RemoveAll(r.snapDir); err != nil {
		t.Fatal(err)
	}
	_ = os.MkdirAll(filepath.Join(r.snapDir, warmPartialName), 0o755) // what it still wrote
	done()
	warmMu.Lock()
	delete(warmRuns, r.snapDir)
	warmMu.Unlock()
	close(run.done)
	deadline := time.Now().Add(5 * time.Second)
	for exists(r.snapDir) {
		if time.Now().After(deadline) {
			t.Fatal("what a capture wrote after the delete's wait stayed behind")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestWarmBuilderDeathIsNoSandboxFailure(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	body := func(name string) string {
		i := strings.Index(src, "\nfunc "+name+"(")
		if i < 0 {
			t.Fatalf("%s is gone", name)
		}
		return src[i : i+strings.Index(src[i+1:], "\n}\n")]
	}
	rel := body("releaseDeadVM")
	g, c, p := strings.Index(rel, "isWarmBuilder(sandboxID)"), strings.Index(rel, "captureErr("), strings.Index(rel, "postJSON(")
	if g < 0 || c < 0 || p < 0 || g > c || g > p {
		t.Fatal("releaseDeadVM must return for a warm-capture builder before it pages or publishes a failed-start")
	}
	if !strings.Contains(body("publishSandboxFailed"), "isWarmBuilder(sandboxID)") {
		t.Fatal("publishSandboxFailed must never publish a warm-capture builder")
	}
}

func TestWarmFlagClaimsTheBuilderAddress(t *testing.T) {
	newWarmRig(t)
	idx := warmBuilderIPIdx()
	off := false
	noteSnapshotWarmCapture(&off, nil)
	refreshTemplateIPClaims()
	ipMu.Lock()
	claimed := templateIPClaims[idx]
	ipMu.Unlock()
	if claimed {
		t.Fatal("flag off: the builder address must stay in the pool")
	}
	on := true
	noteSnapshotWarmCapture(&on, nil)
	for _, step := range []string{"note", "refresh"} {
		ipMu.Lock()
		claimed = templateIPClaims[idx]
		ipMu.Unlock()
		if !claimed {
			t.Fatalf("after %s with the flag on, allocIP may hand out the builder address", step)
		}
		refreshTemplateIPClaims()
	}
	noteSnapshotWarmCapture(nil, nil) // a CP without the fields: kept as it was
	if !snapshotWarmCapture.Load() {
		t.Fatal("an absent field turned the flag off")
	}
}

func TestWarmImageFits(t *testing.T) {
	sm := snapDiskMeta{DiskOnly: true, Cpu: 2, RamMb: 1024}
	good := warmMeta{V: warmMetaVersion, Cpu: 2, RamMb: 1024, Kernel: "/k", FsFrozen: true}
	for name, c := range map[string]struct {
		m      warmMeta
		ram    int
		kernel string
		srso   bool
		fits   bool
	}{
		"as captured":             {good, 0, "/k", false, true},
		"the same RAM named":      {good, 1024, "/k", false, true},
		"no kernel named":         {good, 0, "", false, true},
		"another RAM":             {good, 2048, "/k", false, false},
		"another kernel":          {good, 0, "/k2", false, false},
		"srso asked":              {good, 0, "/k", true, false},
		"unfrozen":                {warmMeta{V: warmMetaVersion, Cpu: 2, RamMb: 1024, Kernel: "/k"}, 0, "/k", false, false},
		"another version":         {warmMeta{V: 9, Cpu: 2, RamMb: 1024, Kernel: "/k", FsFrozen: true}, 0, "/k", false, false},
		"captured at another cpu": {warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 1024, Kernel: "/k", FsFrozen: true}, 0, "/k", false, false},
	} {
		if why := warmImageFits(c.m, sm, c.ram, c.kernel, c.srso); (why == "") != c.fits {
			t.Errorf("%s: fits=%v why=%q", name, why == "", why)
		}
	}
}

// publishWarm lays out a captured image as captureWarmImage leaves it.
func (r *warmRig) publishWarm(m warmMeta) string {
	warm := filepath.Join(r.snapDir, warmDirName)
	_ = os.MkdirAll(warm, 0o755)
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs.ext4"} {
		r.write(filepath.Join(warm, f), "x")
	}
	b, _ := json.Marshal(m)
	r.write(filepath.Join(warm, warmMetaName), string(b))
	r.write(filepath.Join(warm, warmDurableName), "")
	return warm
}

func TestWarmImageIsUsedAfterAHostRebootOnlyOnceDurable(t *testing.T) {
	r := newWarmRig(t)
	snapshotWarmCapture.Store(true)
	warmRestoreFn = func(string, cloneImage, int, int, map[string]string, *egresspolicy.Wire) (string, error) {
		return "10.42.3.3", nil
	}
	m := warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux", FsFrozen: true,
		GuestIP: encodeIP(warmBuilderIPIdx()), GuestMac: guestMAC(warmBuilderIPIdx()), HostBoot: "an-earlier-boot"}
	warm := r.publishWarm(m)
	_ = os.Remove(filepath.Join(warm, warmDurableName))
	if _, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); used || !strings.Contains(why, "durable") {
		t.Fatalf("an unsynced image from an earlier host boot: used=%v why=%q", used, why)
	}
	if hostBootID() == "" {
		t.Skip("no /proc/sys/kernel/random/boot_id here")
	}
	m.HostBoot = hostBootID() // captured on this boot: its pages are in the page cache or on disk
	b, _ := json.Marshal(m)
	r.write(filepath.Join(warm, warmMetaName), string(b))
	if _, used, why, err := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); !used || err != nil {
		t.Fatalf("an image of this host boot: used=%v why=%q err=%v", used, why, err)
	}
	m.HostBoot = "an-earlier-boot"
	b, _ = json.Marshal(m)
	r.write(filepath.Join(warm, warmMetaName), string(b))
	r.write(filepath.Join(warm, warmDurableName), "")
	if _, used, why, err := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); !used || err != nil {
		t.Fatalf("a durable image from an earlier host boot: used=%v why=%q err=%v", used, why, err)
	}
}

func TestWarmCloneRestoresAFittingImageLikeATemplateFork(t *testing.T) {
	r := newWarmRig(t)
	snapshotWarmCapture.Store(true)
	ip, mac := encodeIP(warmBuilderIPIdx()), guestMAC(warmBuilderIPIdx())
	warm := r.publishWarm(warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux", GuestIP: ip, GuestMac: mac, FsFrozen: true})
	var got cloneImage
	var gotCPU, gotRAM int
	warmRestoreFn = func(id string, img cloneImage, cpu, ramMb int, env map[string]string, egress *egresspolicy.Wire) (string, error) {
		got, gotCPU, gotRAM = img, cpu, ramMb
		return "10.42.7.7", nil
	}
	newIP, used, why, err := warmSnapshotClone("sbx_CHILD", r.src, r.snap, "/k/vmlinux", 0, nil, nil)
	if !used || err != nil || newIP != "10.42.7.7" {
		t.Fatalf("used=%v err=%v why=%q ip=%s", used, err, why, newIP)
	}
	if got.snapDir != warm || got.rootfs != filepath.Join(warm, "rootfs.ext4") {
		t.Fatalf("restored from %s / %s", got.snapDir, got.rootfs)
	}
	if got.bindBaked {
		t.Fatal("a warm clone must never answer for the builder address")
	}
	if !got.thawFS || got.bakedIP != ip || got.bakedMac != mac {
		t.Fatalf("image %+v", got)
	}
	if gotCPU != 1 || gotRAM != 512 {
		t.Fatalf("restored at cpu=%d ram=%d", gotCPU, gotRAM)
	}
	warmMu.Lock()
	n := len(warmUsers)
	warmMu.Unlock()
	if n != 0 {
		t.Fatal("the restore's hold on the image outlived it")
	}
	// A restore that fails is the caller's to cold-boot.
	warmRestoreFn = func(string, cloneImage, int, int, map[string]string, *egresspolicy.Wire) (string, error) {
		return "", errors.New("guest unreachable post-restore")
	}
	if _, used, _, err := warmSnapshotClone("sbx_CHILD2", r.src, r.snap, "/k/vmlinux", 0, nil, nil); !used || err == nil {
		t.Fatalf("a failed warm restore: used=%v err=%v", used, err)
	}
}

func TestWarmCloneMissesColdBoot(t *testing.T) {
	r := newWarmRig(t)
	called := false
	warmRestoreFn = func(string, cloneImage, int, int, map[string]string, *egresspolicy.Wire) (string, error) {
		called = true
		return "", nil
	}
	ip := encodeIP(warmBuilderIPIdx())
	m := warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux", GuestIP: ip, GuestMac: guestMAC(warmBuilderIPIdx()), FsFrozen: true}
	r.publishWarm(m)
	// Flag off: nothing read, nothing said.
	snapshotWarmCapture.Store(false)
	if _, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); used || why != "" {
		t.Fatalf("flag off: used=%v why=%q", used, why)
	}
	snapshotWarmCapture.Store(true)
	// Another RAM than the capture's.
	if _, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 1024, nil, nil); used || why == "" {
		t.Fatalf("RAM mismatch: used=%v why=%q", used, why)
	}
	// Its baked address held by a sandbox.
	vmsMu.Lock()
	vms["sbx_HOLDER"] = &vmEntry{ip: ip}
	vmsMu.Unlock()
	if _, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); used || !strings.Contains(why, "held") {
		t.Fatalf("baked address held: used=%v why=%q", used, why)
	}
	vmsMu.Lock()
	delete(vms, "sbx_HOLDER")
	vmsMu.Unlock()
	// The clone's cold boot would ask for the guest SRSO mode.
	guestSRSOMu.Lock()
	guestSRSOWanted["sbx_C"] = true
	guestSRSOMu.Unlock()
	t.Cleanup(func() { forgetSandboxGuestSRSO("sbx_C") })
	if _, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); used || !strings.Contains(why, "SRSO") {
		t.Fatalf("srso: used=%v why=%q", used, why)
	}
	forgetSandboxGuestSRSO("sbx_C")
	// An incomplete image.
	_ = os.Remove(filepath.Join(r.snapDir, warmDirName, "memory-ranges"))
	if _, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); used || !strings.Contains(why, "missing") {
		t.Fatalf("incomplete image: used=%v why=%q", used, why)
	}
	if called {
		t.Fatal("a miss restored")
	}
}

func TestWarmCloneWaitsBrieflyForARunningCaptureThenColdBoots(t *testing.T) {
	r := newWarmRig(t)
	snapshotWarmCapture.Store(true)
	warmRestoreWait = 120 * time.Millisecond
	_, cancel := context.WithCancel(context.Background())
	defer cancel()
	run := newWarmRun(cancel)
	warmMu.Lock()
	warmRuns[r.snapDir] = run
	warmMu.Unlock()
	t.Cleanup(func() {
		warmMu.Lock()
		delete(warmRuns, r.snapDir)
		warmMu.Unlock()
	})
	// Still booting its builder (~1-2 s to go): not waited for at all.
	t0 := time.Now()
	_, used, why, _ := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil)
	if took := time.Since(t0); used || !strings.Contains(why, "not waited for") || took > warmRestoreWait/2 {
		t.Fatalf("a capture still booting: used=%v why=%q took=%s", used, why, took)
	}
	// Its image written: waited for, at most warmRestoreWait.
	markWarmPhase(r.snapDir, warmPhaseImageOut)
	t0 = time.Now()
	_, used, why, _ = warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil)
	took := time.Since(t0)
	if used || !strings.Contains(why, "still running") {
		t.Fatalf("used=%v why=%q", used, why)
	}
	if took < warmRestoreWait || took > warmRestoreWait+time.Second {
		t.Fatalf("waited %s for a running capture, want about %s", took, warmRestoreWait)
	}
	// A capture that finishes inside the wait is used.
	warmRestoreFn = func(string, cloneImage, int, int, map[string]string, *egresspolicy.Wire) (string, error) {
		return "10.42.1.2", nil
	}
	warmRestoreWait = 2 * time.Second
	go func() {
		time.Sleep(50 * time.Millisecond)
		r.publishWarm(warmMeta{V: warmMetaVersion, Cpu: 1, RamMb: 512, Kernel: "/k/vmlinux",
			GuestIP: encodeIP(warmBuilderIPIdx()), GuestMac: guestMAC(warmBuilderIPIdx()), FsFrozen: true})
		close(run.done)
	}()
	if _, used, why, err := warmSnapshotClone("sbx_C", r.src, r.snap, "/k/vmlinux", 0, nil, nil); !used || err != nil {
		t.Fatalf("a capture done inside the wait: used=%v why=%q err=%v", used, why, err)
	}
}

func TestSnapshotDeleteCancelsARunningCaptureAndNothingComesBack(t *testing.T) {
	r := newWarmRig(t)
	snapshotWarmCapture.Store(true)
	r.ready = make(chan struct{})
	startWarmCapture(r.src, r.snap, 0, nil)
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(r.steps(), "ready") {
		if time.Now().After(deadline) {
			t.Fatalf("the capture never booted its builder: %q", r.steps())
		}
		time.Sleep(5 * time.Millisecond)
	}
	// snapshot.delete: quiesce, remove, done. The builder's agent has not
	// answered yet: the delete must not wait for it.
	t0 := time.Now()
	done := quiesceWarm(r.snapDir)
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("the delete waited %s for a builder still booting", took)
	}
	if err := os.RemoveAll(r.snapDir); err != nil {
		t.Fatal(err)
	}
	done()
	close(r.ready)
	time.Sleep(50 * time.Millisecond)
	if exists(r.snapDir) {
		t.Fatalf("the deleted snapshot came back: %v", r.steps())
	}
	if strings.Contains(r.steps(), "snapshot") {
		t.Fatalf("a cancelled capture went on to snapshot: %s", r.steps())
	}
	vmsMu.Lock()
	n := len(vms)
	vmsMu.Unlock()
	if n != 0 || len(r.stopped) != 1 {
		t.Fatalf("builder left running (vms=%d stopped=%v)", n, r.stopped)
	}
	// A capture or a warm restore asked for while it is being removed is refused.
	done = quiesceWarm(r.snapDir)
	startWarmCapture(r.src, r.snap, 0, nil)
	warmMu.Lock()
	queued := warmRuns[r.snapDir] != nil
	warmMu.Unlock()
	done()
	if queued {
		t.Fatal("a capture started under a delete")
	}
}

func TestSandboxDeleteKeepsADurableSnapshotsWarmImageAndCancelsTheRest(t *testing.T) {
	r := newWarmRig(t)
	durable := filepath.Join(dataRoot, "snapshots", r.src, "snap_DURABLE")
	_ = os.MkdirAll(filepath.Join(durable, warmDirName), 0o755)
	r.write(filepath.Join(durable, "snap-meta.json"), `{"diskOnly":true,"durable":true,"cpu":1,"ramMb":512}`)
	r.write(filepath.Join(durable, warmDirName, "memory-ranges"), "kept")
	_ = os.MkdirAll(filepath.Join(r.snapDir, warmPartialName), 0o755)
	ctx, cancel := context.WithCancel(context.Background())
	run := newWarmRun(cancel)
	warmMu.Lock()
	warmRuns[r.snapDir] = run
	warmMu.Unlock()
	go func() { // a capture that stops when cancelled
		<-ctx.Done()
		warmMu.Lock()
		delete(warmRuns, r.snapDir)
		warmMu.Unlock()
		close(run.done)
	}()
	removeSnapshotsKeepingDurable(r.src)
	if exists(r.snapDir) {
		t.Fatal("a non-durable snapshot outlived its sandbox")
	}
	if !exists(filepath.Join(durable, warmDirName, "memory-ranges")) {
		t.Fatal("a durable snapshot lost its warm image with its sandbox")
	}
	select {
	case <-run.done:
	default:
		t.Fatal("the removed snapshot's capture was never cancelled")
	}
}

func TestSweepWarmLeftoversRemovesCutShortCapturesOnly(t *testing.T) {
	r := newWarmRig(t)
	jail := filepath.Join(dataRoot, "vms", warmBuilderPrefix+"0badf00d")
	_ = os.MkdirAll(jail, 0o755)
	sbxJail := filepath.Join(dataRoot, "vms", "sbx_KEEP")
	_ = os.MkdirAll(sbxJail, 0o755)
	_ = os.MkdirAll(filepath.Join(r.snapDir, warmPartialName), 0o755)
	warm := r.publishWarm(warmMeta{V: warmMetaVersion})
	sweepWarmLeftovers()
	if exists(jail) || exists(filepath.Join(r.snapDir, warmPartialName)) {
		t.Fatal("a cut-short capture's leftovers stayed")
	}
	if !exists(sbxJail) || !exists(warm) || !exists(filepath.Join(r.snapDir, "rootfs.ext4")) {
		t.Fatal("the sweep removed what is not a leftover")
	}
}

func TestWarmImagesAreRestoreSourcesForPerVMUIDs(t *testing.T) {
	r := newWarmRig(t)
	warm := r.publishWarm(warmMeta{V: warmMetaVersion})
	found := false
	for _, d := range chSnapshotSourceDirs() {
		found = found || d == warm
	}
	if !found {
		t.Fatalf("%s is not among the restore sources whose ACLs a boot scrub revokes", warm)
	}
}

func TestWarmBuildersStayOffTheControlPlanesBooksAndGuestSweeps(t *testing.T) {
	newWarmRig(t)
	vmsMu.Lock()
	vms["sbx_REAL"] = &vmEntry{}
	vms[warmBuilderPrefix+"00000001"] = &vmEntry{}
	vmsMu.Unlock()
	owned, inMap := ownedSandboxSnapshot()
	if len(owned) != 1 || owned[0] != "sbx_REAL" {
		t.Fatalf("owned %v", owned)
	}
	if _, ok := inMap[warmBuilderPrefix+"00000001"]; ok {
		t.Fatal("a builder is in the owned set")
	}
	src, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	trim, err := os.ReadFile("guest_trim.go")
	if err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"resyncDriftedGuestClocks": string(src), "ensureNetKeepalives": string(src), "trimAllGuests": string(trim),
	} {
		i := strings.Index(body, "func "+name+"(")
		if i < 0 {
			t.Fatalf("%s is gone", name)
		}
		end := strings.Index(body[i:], "\n}\n")
		if !strings.Contains(body[i:i+end], "isWarmBuilder(id)") {
			t.Fatalf("%s reaches a warm-capture builder's guest", name)
		}
	}
}

func TestWarmWiringInTheCommandHandlers(t *testing.T) {
	b, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(b)
	section := func(from, to string) string {
		i := strings.Index(src, from)
		if i < 0 {
			t.Fatalf("not found: %q", from)
		}
		j := strings.Index(src[i+len(from):], to)
		if j < 0 {
			t.Fatalf("not found after %q: %q", from, to)
		}
		return src[i : i+len(from)+j]
	}
	snap := section(`case "sandbox.snapshot":`, `case "sandbox.restore":`)
	if !strings.Contains(snap, `if p.SnapshotKind == "user" {`) || strings.Index(snap, "startWarmCapture(") < strings.Index(snap, "result = res") {
		t.Fatal("sandbox.snapshot must start a warm capture for a user snapshot only, after it succeeded")
	}
	clone := section(`case "sandbox.clone":`, `case "sandbox.archive":`)
	w, c := strings.Index(clone, "warmSnapshotCloneWithSnapshotHeld("), strings.Index(clone, "restoreVMWithSnapshotHeld(p.SandboxID")
	if w < 0 || c < 0 || w > c || strings.Index(clone, "memoryCloneFromStopped(") > w {
		t.Fatal("sandbox.clone must try the warm image of a disk copy before its cold boot")
	}
	del := section(`case "snapshot.delete":`, `case "sandbox.egress_policy":`)
	q, rm := strings.Index(del, "quiesceWarm(snapPath)"), strings.Index(del, "os.RemoveAll(snapPath)")
	if q < 0 || rm < 0 || q > rm {
		t.Fatal("snapshot.delete must quiesce the snapshot's warm capture before removing it")
	}
	startup := section("\tsweepOrphanCH()\n", "go func() {")
	if !strings.Contains(startup, "sweepWarmLeftovers()") {
		t.Fatal("startup must sweep a cut-short capture's leftovers after the orphan CH sweep")
	}
	if !strings.Contains(src, "noteSnapshotWarmCapture(resp.SnapshotWarmCapture, resp.SnapshotWarmCaptureAny)") {
		t.Fatal("the heartbeat answer's snapshotWarmCapture is never applied")
	}
}
