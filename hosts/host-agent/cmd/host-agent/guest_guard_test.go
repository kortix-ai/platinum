package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// Sized to the disk: a quarter second of its rate before background
// writeback, two seconds before writers are throttled, within bounds.
func TestGuestWritebackSizedToTheDisk(t *testing.T) {
	for _, c := range []struct {
		mbps     uint64
		bg, hard int64
	}{
		{200, 50_000_000, 400_000_000},  // PTXP machines today
		{0, 125_000_000, 1_000_000_000}, // no limit: guestDirtyAssumeBps
		{10, guestDirtyBgMin, guestDirtyHardMin},
		{5000, guestDirtyBgMax, guestDirtyHardMax},
	} {
		w := guestWritebackFor(vmRateLimits{DiskMBps: c.mbps})
		if w.BgBytes != c.bg || w.HardBytes != c.hard || w.ExpireCs != 500 || w.WakeupCs != 100 {
			t.Errorf("%d MB/s: %+v, want bg %d hard %d", c.mbps, w, c.bg, c.hard)
		}
	}
	cl := guestWritebackFor(vmRateLimits{DiskMBps: 200}).cmdline()
	if !strings.Contains(cl, " sysctl.vm.dirty_bytes=400000000 sysctl.vm.dirty_background_bytes=50000000") {
		t.Errorf("cmdline %q: the hard limit must come first (it zeroes dirty_ratio)", cl)
	}
}

func writeFile(t *testing.T, root, p, s string) {
	t.Helper()
	p = filepath.Join(root, p)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, root, p string) string {
	b, _ := os.ReadFile(filepath.Join(root, p))
	return strings.TrimSpace(string(b))
}

// A running guest is brought down to the limits: the kernel defaults (ratio
// based, *_bytes 0) and a looser value are lowered, a tighter one an image
// set is kept, and the steady state prints nothing.
func TestGuestWritebackScriptOnlyLowers(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := t.TempDir()
	writeFile(t, root, "proc/sys/vm/dirty_bytes", "0")
	writeFile(t, root, "proc/sys/vm/dirty_background_bytes", "0")
	writeFile(t, root, "proc/sys/vm/dirty_expire_centisecs", "3000")
	writeFile(t, root, "proc/sys/vm/dirty_writeback_centisecs", "50") // tighter: kept
	w := guestWritebackFor(vmRateLimits{DiskMBps: 200})
	run := func() string {
		cmd := exec.Command("sh", "-c", "R="+root+"\n"+w.script())
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return string(out)
	}
	out := run()
	for k, want := range map[string]string{"dirty_bytes": "400000000", "dirty_background_bytes": "50000000",
		"dirty_expire_centisecs": "500", "dirty_writeback_centisecs": "50"} {
		if got := readFile(t, root, "proc/sys/vm/"+k); got != want {
			t.Errorf("%s = %s, want %s", k, got, want)
		}
	}
	if strings.Count(out, "\n") != 3 {
		t.Errorf("first run said %q, want three changes", out)
	}
	if out := run(); out != "" {
		t.Errorf("steady state said %q", out)
	}
}

// diskSim is what a fake guest's disks do each second.
type diskSim struct {
	busyMs       int              // io_ticks per second, uncapped
	cappedBusyMs int              // and while pt-work's writes are capped (0: the same)
	workWbps     int64            // pt-work's writes to vda (io.stat wbytes) per second
	writers      map[string]int64 // pid -> write_bytes per second
}

// fakeDiskGuest makes the guard's one-second nap (the tmpfs sleep it prefers)
// advance a fake guest by a second: the uptime, vda and vdb's io_ticks, pt-work's
// io.stat and each writer's write_bytes. Its first state (second 0) is
// written here.
func fakeDiskGuest(t *testing.T, root string, sim diskSim) {
	t.Helper()
	if sim.cappedBusyMs == 0 {
		sim.cappedBusyMs = sim.busyMs
	}
	var b strings.Builder
	fmt.Fprintf(&b, "#!/bin/sh\nR=%q\nn=$(cat \"$R/clock\" 2>/dev/null || echo 0)\ntk=$(cat \"$R/ticks\" 2>/dev/null || echo 0)\nstep() {\n", root)
	b.WriteString("echo \"$((100 + $1)).00 1.0\" > \"$R/proc/uptime\"\n")
	for _, d := range []string{"vda", "vdb"} {
		fmt.Fprintf(&b, "echo \"   1 0 8 0 50 0 400 0 0 $tk 0\" > \"$R/sys/block/%s/stat\"\n", d)
	}
	fmt.Fprintf(&b, "echo \"253:0 rbytes=0 wbytes=$(($1 * %d)) rios=0 wios=1 dbytes=0 dios=0\" > \"$R/sys/fs/cgroup/pt-work/io.stat\"\n", sim.workWbps)
	for pid, rate := range sim.writers {
		fmt.Fprintf(&b, "printf 'rchar: 1\\nwrite_bytes: %%s\\n' $((5000000000 + $1 * %d)) > \"$R/proc/%s/io\"\n", rate, pid)
	}
	fmt.Fprintf(&b, "}\nif [ \"$1\" = init ]; then step 0; exit 0; fi\n"+
		"if grep -qs 'wbps=[0-9]' \"$R/sys/fs/cgroup/pt-work/io.max\"; then tk=$((tk + %d)); else tk=$((tk + %d)); fi\n"+
		"echo $tk > \"$R/ticks\"\nn=$((n + 1)); echo $n > \"$R/clock\"; step $n\n", sim.cappedBusyMs, sim.busyMs)
	writeFile(t, root, "run/pt/sleep", b.String())
	if err := os.Chmod(filepath.Join(root, "run/pt/sleep"), 0o755); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(filepath.Join(root, "run/pt/sleep"), "init").CombinedOutput(); err != nil {
		t.Fatalf("fake guest init: %v %s", err, out)
	}
}

// diskRoot is a fake guest whose io "full" pressure is 95%: init, the agent,
// and the work's processes (pid -> comm), all in the root group, with two
// virtio disks and a shared volume (fuse.nodefs, mount id 42) at /mnt/shared.
func diskRoot(t *testing.T, procs map[string]string) string {
	t.Helper()
	root := t.TempDir()
	cg := "sys/fs/cgroup/"
	work := ""
	writeFile(t, root, "proc/1/comm", "pt-init\n")
	writeFile(t, root, "proc/50/comm", "invm-agent\n")
	for pid, comm := range procs {
		work += pid + "\n"
		writeFile(t, root, "proc/"+pid+"/comm", comm+"\n")
		writeFile(t, root, "proc/"+pid+"/io", "rchar: 1\nwrite_bytes: 5000000000\n")
	}
	writeFile(t, root, cg+"cgroup.subtree_control", "")
	writeFile(t, root, cg+"cgroup.procs", "1\n50\n")
	writeFile(t, root, "proc/pressure/io", "some avg10=99.00 avg60=50.00 avg300=10.00 total=1\nfull avg10=95.00 avg60=40.00 avg300=9.00 total=1\n")
	writeFile(t, root, "proc/self/mountinfo", "30 1 253:0 / / rw,relatime shared:1 - ext4 /dev/vda rw\n"+
		"42 30 0:50 / /mnt/shared rw,nosuid,nodev,relatime shared:5 - fuse.nodefs nodefs rw,user_id=0,group_id=0\n")
	writeFile(t, root, "sys/block/vda/dev", "253:0\n")
	writeFile(t, root, "sys/block/vdb/dev", "253:16\n")
	writeFile(t, root, cg+"pt-control/cgroup.procs", "")
	// The fake cgroup.procs keeps only the last pid written to it: the work
	// starts in pt-work.
	writeFile(t, root, cg+"pt-work/cgroup.procs", work)
	return root
}

// usesSharedVolume gives pid a file of the shared volume, open (fd 3) or
// mapped.
func usesSharedVolume(t *testing.T, root, pid string, mapped bool) {
	t.Helper()
	if mapped {
		writeFile(t, root, "proc/"+pid+"/maps", "7f0000000000-7f0040000000 r--s 00000000 00:32 12                         /mnt/shared/data/weights.bin\n"+
			"7f1000000000-7f1000021000 r-xp 00000000 fd:00 99                         /usr/lib/libc.so.6\n")
	} else {
		writeFile(t, root, "proc/"+pid+"/fdinfo/3", "pos:\t0\nflags:\t0100002\nmnt_id:\t42\nino:\t12\n")
	}
}

// The guard on a fake root: the control path (the agent) goes to pt-control,
// the work to pt-work, PID 1 stays; under sustained full I/O pressure with the
// guest's own disk busy and a process writing to it, pt-work's writes are
// capped on every virtio disk, never pt-control's, and it says so with the
// top writer.
func TestPtGuardIsolatesAndThrottles(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := diskRoot(t, map[string]string{"77": "node"})
	cg := "sys/fs/cgroup/"
	// The work starts in the root group with the agent.
	writeFile(t, root, cg+"cgroup.procs", "1\n50\n77\n")
	writeFile(t, root, cg+"pt-work/cgroup.procs", "")
	fakeDiskGuest(t, root, diskSim{busyMs: 950, workWbps: 50_000_000, writers: map[string]int64{"77": 50_000_000}})
	runGuard(t, root, "PT_GUARD_TICKS=2", "PT_GUARD_ON_SECS=1", "PT_GUARD_DISK_BPS=200000000")
	if got := readFile(t, root, cg+"cgroup.subtree_control"); !strings.Contains(got, "+io") || !strings.Contains(got, "+memory") {
		t.Errorf("subtree_control %q: io and memory not enabled", got)
	}
	// The fake cgroup.procs keeps the last pid written to it.
	if got := readFile(t, root, cg+"pt-control/cgroup.procs"); got != "50" {
		t.Errorf("pt-control holds %q, want the agent (50)", got)
	}
	if got := readFile(t, root, cg+"pt-work/cgroup.procs"); got != "77" {
		t.Errorf("pt-work holds %q, want the work (77)", got)
	}
	if got := readFile(t, root, cg+"pt-control/cpu.weight"); got != "1000" {
		t.Errorf("pt-control cpu.weight %q", got)
	}
	if got := readFile(t, root, cg+"pt-control/io.max"); got != "" {
		t.Errorf("pt-control was throttled: %q", got)
	}
	if got := readFile(t, root, cg+"pt-work/io.max"); got != "253:16 wbps=160000000" {
		t.Errorf("pt-work io.max %q, want the last disk capped at 80 percent of the rate", got)
	}
	ev := readFile(t, root, "run/pt/events")
	if !strings.Contains(ev, "disk busy 95%") || !strings.Contains(ev, "slowed writes of the box's work to 160 MB/s") ||
		!strings.Contains(ev, "Top writer: node (pid 77) at 50 MB/s") {
		t.Errorf("events %q", ev)
	}
}

// A stall that is not the guest's disk does nothing: io "full" pressure at 95%
// for as long as it would take to cap and to stop, while the guest's disks are
// idle (a shared volume stalled across hosts), or the disk is busy but nobody
// in the work writes to it now, or the only writer uses the shared volume.
// Nothing is capped, nobody is named or stopped (2026-11-20: a reader of a
// file mapped from the shared volume, 0 MB/s, was stopped as "the top
// writer" because it had written most since it started).
func TestPtGuardIgnoresAStallThatIsNotItsDisk(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name   string
		busyMs int
		rate   int64
		open   bool // the process has a shared-volume file open
		mapped bool // or mapped
	}{
		{"a reader of the stalled shared volume, disk idle", 20, 0, false, true},
		{"a writer to the shared volume, disk idle", 20, 80_000_000, true, false},
		{"the disk busy, nobody writing now", 1000, 0, false, false},
		{"the disk busy, the only writer writes to the shared volume", 1000, 80_000_000, true, false},
		{"the disk busy, the only writer maps the shared volume", 1000, 80_000_000, false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := diskRoot(t, map[string]string{"77": "python3"})
			cg := "sys/fs/cgroup/"
			if c.open || c.mapped {
				usesSharedVolume(t, root, "77", c.mapped)
			}
			fakeDiskGuest(t, root, diskSim{busyMs: c.busyMs, writers: map[string]int64{"77": c.rate}})
			runGuard(t, root, "PT_GUARD_TICKS=4", "PT_GUARD_ON_SECS=1", "PT_GUARD_CEIL_SECS=1", "PT_GUARD_KILL_SECS=1")
			if got := readFile(t, root, cg+"pt-work/io.max"); got != "" {
				t.Errorf("pt-work io.max %q, want untouched", got)
			}
			if got := readFile(t, root, "run/pt/killed"); got != "" {
				t.Errorf("killed %q, want nobody", got)
			}
			if ev := readFile(t, root, "run/pt/events"); ev != "" {
				t.Errorf("events %q, want none", ev)
			}
		})
	}
}

// A real disk hog is still handled: the guest's disk busy, io full past the
// kill line, and a process filling the disk: its writes are capped and it
// alone is stopped (SIGTERM), never the reader of the shared volume next to
// it nor an older writer that has stopped writing.
func TestPtGuardStopsADiskHog(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := diskRoot(t, map[string]string{"77": "dd", "88": "python3", "99": "cargo"})
	cg := "sys/fs/cgroup/"
	usesSharedVolume(t, root, "88", true)
	// cargo has written more than dd ever will, but writes nothing now.
	writeFile(t, root, "proc/99/io", "write_bytes: 900000000000\n")
	fakeDiskGuest(t, root, diskSim{busyMs: 990, workWbps: 120_000_000, writers: map[string]int64{"77": 120_000_000, "88": 0}})
	runGuard(t, root, "PT_GUARD_TICKS=2", "PT_GUARD_ON_SECS=1", "PT_GUARD_KILL_SECS=1", "PT_GUARD_DISK_BPS=200000000")
	if got := readFile(t, root, cg+"pt-work/io.max"); got != "253:16 wbps=160000000" {
		t.Errorf("pt-work io.max %q, want capped", got)
	}
	if got := readFile(t, root, "run/pt/killed"); got != "TERM 77" {
		t.Errorf("killed %q, want only dd (77)", got)
	}
	ev := readFile(t, root, "run/pt/events")
	for _, want := range []string{"Top writer: dd (pid 77) at 120 MB/s", "stopping its top writer dd (pid 77, 120 MB/s)"} {
		if !strings.Contains(ev, want) {
			t.Errorf("events lack %q:\n%s", want, ev)
		}
	}
	if strings.Contains(ev, "python3") || strings.Contains(ev, "cargo") {
		t.Errorf("the reader or the idle writer was named:\n%s", ev)
	}
}

// Under its cap the disk is idle part of the time (the cap holds the writes
// back before they reach it): the hog still counts as the stall while the
// work's writes to the disk run into the cap, and is stopped. When they do
// not (the work no longer writes to the disk), the stall is not the disk's:
// nobody is stopped and the cap is lifted.
func TestPtGuardStopsADiskHogUnderItsCap(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name     string
		workWbps int64
		ticks    string
		killed   string
		said     string
	}{
		{"writes run into the cap", 160_000_000, "4", "TERM 77", "stopping its top writer dd (pid 77, 160 MB/s)"},
		{"no writes reach the disk", 0, "5", "", "the disk caught up"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := diskRoot(t, map[string]string{"77": "dd"})
			fakeDiskGuest(t, root, diskSim{busyMs: 990, cappedBusyMs: 300, workWbps: c.workWbps,
				writers: map[string]int64{"77": 160_000_000}})
			runGuard(t, root, "PT_GUARD_TICKS="+c.ticks, "PT_GUARD_ON_SECS=1", "PT_GUARD_KILL_SECS=3", "PT_GUARD_OFF_SECS=2",
				"PT_GUARD_DISK_BPS=200000000")
			if got := readFile(t, root, "run/pt/killed"); got != c.killed {
				t.Errorf("killed %q, want %q", got, c.killed)
			}
			if ev := readFile(t, root, "run/pt/events"); !strings.Contains(ev, c.said) {
				t.Errorf("events lack %q:\n%s", c.said, ev)
			}
		})
	}
}

// pt-control's memory.min follows what the group uses (plus 64 MiB),
// between the floor and the smaller of 1 GiB and 1/16 of RAM, and its swap is
// off: the control path's pages are never reclaimed under memory pressure.
func TestPtGuardControlMemoryFollowsUse(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name          string
		current, memK int64
		want          string
	}{
		{"use plus headroom", 500 << 20, 66700008, "591396864"},
		{"capped at 1 GiB", 2 << 30, 66700008, "1073741824"},
		{"capped at a sixteenth of a small guest", 500 << 20, 4194304, "268435456"},
		{"never under the floor", 10 << 20, 66700008, "268435456"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			cg := "sys/fs/cgroup/"
			writeFile(t, root, cg+"cgroup.subtree_control", "")
			writeFile(t, root, cg+"cgroup.procs", "1\n")
			writeFile(t, root, "proc/1/comm", "pt-init\n")
			writeFile(t, root, "proc/uptime", "123.45 1.0\n")
			writeFile(t, root, "proc/pressure/io", "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n")
			writeFile(t, root, "proc/meminfo", fmt.Sprintf("MemTotal:       %d kB\n", c.memK))
			writeFile(t, root, "run/pt/.keep", "")
			for _, g := range []string{"pt-control", "pt-work"} {
				writeFile(t, root, cg+g+"/cgroup.procs", "")
			}
			writeFile(t, root, cg+"pt-control/memory.current", fmt.Sprintf("%d\n", c.current))
			cmd := exec.Command("sh", "pt-guard.sh")
			cmd.Env = append(os.Environ(), "PT_GUARD_ROOT="+root, "PT_GUARD_ONCE=1")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("guard: %v\n%s", err, out)
			}
			if got := readFile(t, root, cg+"pt-control/memory.min"); got != c.want {
				t.Errorf("memory.min %s, want %s", got, c.want)
			}
			if got := readFile(t, root, cg+"pt-control/memory.swap.max"); got != "0" {
				t.Errorf("memory.swap.max %q, want 0", got)
			}
		})
	}
}

// The ceiling: a cap that leaves the guest stalled at or over PSI_CEIL is
// raised by a quarter, and lifted once that reaches the disk's rate, with a
// line saying so: the guard never keeps io full past the ceiling by itself.
func TestPtGuardThrottleStepsOffUnderTheCeiling(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		throttlePct  string
		wantIoMax    string
		wantSaidPart string
	}{
		{"50", "253:16 wbps=125000000", "raised their limit to 125 MB/s"},
		{"80", "253:16 wbps=max", "writes run at full speed again (not slowed again for 300s)"},
	} {
		t.Run(c.throttlePct, func(t *testing.T) {
			root := diskRoot(t, map[string]string{"77": "node"})
			cg := "sys/fs/cgroup/"
			fakeDiskGuest(t, root, diskSim{busyMs: 1000, workWbps: 50_000_000, writers: map[string]int64{"77": 50_000_000}})
			runGuard(t, root, "PT_GUARD_TICKS=2", "PT_GUARD_ON_SECS=1", "PT_GUARD_CEIL_SECS=1",
				"PT_GUARD_THROTTLE_PCT="+c.throttlePct, "PT_GUARD_DISK_BPS=200000000")
			if got := readFile(t, root, cg+"pt-work/io.max"); got != c.wantIoMax {
				t.Errorf("pt-work io.max %q, want %q", got, c.wantIoMax)
			}
			if ev := readFile(t, root, "run/pt/events"); !strings.Contains(ev, c.wantSaidPart) {
				t.Errorf("events %q, want %q", ev, c.wantSaidPart)
			}
		})
	}
}

// The install fits in a heredoc and names its version; the guard script is
// valid sh.
func TestPtGuardInstall(t *testing.T) {
	s := guestGuardInstall(vmRateLimits{DiskMBps: 200})
	if !strings.Contains(s, "PT_GUARD_DISK_BPS=200000000") || !strings.Contains(s, "v="+ptGuardVersion()) {
		t.Fatalf("install script lacks its config or version")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for name, src := range map[string]string{"guard": ptGuardScript, "install": guestBaselineScript()} {
		if out, err := exec.Command("sh", "-n", "-c", src).CombinedOutput(); err != nil {
			t.Errorf("%s: sh -n: %v %s", name, err, out)
		}
	}
}

// memRoot is a fake guest under sustained full memory pressure: init, the
// agent, an interactive shell holding the most memory, and two work
// processes, node (the biggest of the work) and eslint.
func memRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	cg := "sys/fs/cgroup/"
	writeFile(t, root, cg+"cgroup.subtree_control", "")
	writeFile(t, root, cg+"cgroup.procs", "1\n")
	writeFile(t, root, "proc/uptime", "123.45 1.0\n")
	writeFile(t, root, "proc/pressure/io", "some avg10=90.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=85.00 avg60=0.00 avg300=0.00 total=1\n")
	writeFile(t, root, "proc/pressure/memory", "some avg10=70.00 avg60=40.00 avg300=9.00 total=1\nfull avg10=48.20 avg60=30.00 avg300=8.00 total=1\n")
	writeFile(t, root, "proc/meminfo", "MemTotal:       66700008 kB\n")
	writeFile(t, root, "sys/block/vda/dev", "253:0\n")
	writeFile(t, root, "run/pt/.keep", "")
	for pid, p := range map[string]struct{ comm, pages string }{
		"1": {"pt-init", "100 50"}, "50": {"invm-agent", "9000 8000"},
		"60": {"zsh", "9000000 8000000"}, "77": {"node", "9000000 7340032"}, "88": {"eslint", "900000 262144"},
	} {
		writeFile(t, root, "proc/"+pid+"/comm", p.comm+"\n")
		writeFile(t, root, "proc/"+pid+"/statm", p.pages+" 10 1 0 0 0\n")
	}
	writeFile(t, root, cg+"pt-control/cgroup.procs", "50\n")
	writeFile(t, root, cg+"pt-work/cgroup.procs", "60\n77\n88\n")
	writeFile(t, root, cg+"pt-hog/cgroup.procs", "")
	return root
}

func runGuard(t *testing.T, root string, env ...string) {
	t.Helper()
	cmd := exec.Command("sh", "pt-guard.sh")
	cmd.Env = append(append(os.Environ(), "PT_GUARD_ROOT="+root), env...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("guard: %v\n%s", err, out)
	}
}

// With swap, pt-work's memory.high leaves pt-control's ceiling and a
// page-cache floor (a tenth of RAM, 1-8 GiB) out of RAM, never under half of
// RAM; without swap it is "max" (a ceiling there only stalls the work).
func TestPtGuardWorkMemoryHighLeavesTheCacheFloor(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name string
		memK int64
		want int64
	}{
		// 63.6 GiB: minus 1 GiB control, minus a tenth (6.4 GiB).
		{"a 64 GB box", 66700008, 66700008*1024 - 1<<30 - 66700008*1024/10},
		// 4 GiB: control 256 MiB (1/16), floor 1 GiB (the minimum).
		{"a 4 GB box", 4194304, 4194304*1024 - 256<<20 - 1<<30},
		// 2 GiB: never under half of RAM.
		{"a 2 GB box", 2097152, 2097152 * 1024 / 2},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			writeFile(t, root, "proc/meminfo", fmt.Sprintf("MemTotal:       %d kB\nSwapTotal:      %d kB\n", c.memK, c.memK/4))
			writeFile(t, root, "proc/pressure/memory", "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n")
			runGuard(t, root, "PT_GUARD_ONCE=1")
			if got := readFile(t, root, "sys/fs/cgroup/pt-work/memory.high"); got != fmt.Sprint(c.want) {
				t.Errorf("pt-work memory.high %s, want %d", got, c.want)
			}
		})
	}
	t.Run("no swap", func(t *testing.T) {
		root := memRoot(t)
		writeFile(t, root, "proc/meminfo", "MemTotal:       66700008 kB\nSwapTotal:             0 kB\n")
		writeFile(t, root, "sys/fs/cgroup/pt-work/memory.high", "60000000000\n")
		writeFile(t, root, "proc/pressure/memory", "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n")
		runGuard(t, root, "PT_GUARD_ONCE=1")
		if got := readFile(t, root, "sys/fs/cgroup/pt-work/memory.high"); got != "max" {
			t.Errorf("pt-work memory.high %s without swap, want max", got)
		}
	})
}

// Sustained full memory pressure: the biggest work process (never the shell,
// though it holds more, nor the agent) moves to pt-hog under a tiny
// memory.high, and the user is told; still under pressure, pt-hog is frozen;
// still, its biggest process alone is killed and the rest thawed. The disk
// guard does not slow the writes meanwhile: the disk is busy reading back
// what memory pressure evicted.
func TestPtGuardMemoryPressureThrottlesFreezesThenKillsOneHog(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	cg := "sys/fs/cgroup/"
	runGuard(t, root, "PT_GUARD_TICKS=3", "PT_GUARD_MEM_ON_SECS=1", "PT_GUARD_MEM_FREEZE_SECS=1", "PT_GUARD_MEM_KILL_SECS=1", "PT_GUARD_ON_SECS=1")
	if got := readFile(t, root, cg+"pt-hog/cgroup.procs"); got != "77" {
		t.Errorf("pt-hog holds %q, want node (77)", got)
	}
	if got := readFile(t, root, cg+"pt-hog/memory.high"); got != "67108864" {
		t.Errorf("pt-hog memory.high %q", got)
	}
	if got := readFile(t, root, cg+"pt-hog/cgroup.freeze"); got != "0" {
		t.Errorf("pt-hog cgroup.freeze %q, want thawed after the kill", got)
	}
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want only node (77)", got)
	}
	if got := readFile(t, root, cg+"pt-work/io.max"); got != "" {
		t.Errorf("writes were slowed under memory pressure: %q", got)
	}
	ev := readFile(t, root, "run/pt/events")
	for _, want := range []string{
		"short of memory (stalled 48% for 1s); slowed node (pid 77), which holds 30.0 GB",
		"paused node (pid 77)",
		"stopped node (pid 77, 30.0 GB) so the box stays usable. Nothing else was stopped.",
	} {
		if !strings.Contains(ev, want) {
			t.Errorf("events lack %q:\n%s", want, ev)
		}
	}
	if strings.Contains(ev, "zsh") || strings.Contains(ev, "invm-agent") {
		t.Errorf("the shell or the agent was named:\n%s", ev)
	}
}

// Once pressure stays low, pt-hog is thawed, its ceiling lifted and its
// processes returned to pt-work.
func TestPtGuardMemoryReleaseReturnsTheHog(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	cg := "sys/fs/cgroup/"
	writeFile(t, root, "proc/pressure/memory", "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n")
	writeFile(t, root, cg+"pt-hog/cgroup.procs", "77\n")
	writeFile(t, root, cg+"pt-hog/cgroup.freeze", "1\n")
	writeFile(t, root, cg+"pt-hog/memory.high", "67108864\n")
	// The startup release (a guard replaced while it held a hog).
	runGuard(t, root, "PT_GUARD_ONCE=1")
	if got := readFile(t, root, cg+"pt-hog/cgroup.freeze"); got != "0" {
		t.Errorf("cgroup.freeze %q", got)
	}
	if got := readFile(t, root, cg+"pt-hog/memory.high"); got != "max" {
		t.Errorf("memory.high %q", got)
	}
	if got := readFile(t, root, cg+"pt-work/cgroup.procs"); got != "77" {
		t.Errorf("pt-work last got %q, want the hog back (77)", got)
	}
}

// The zram install is valid sh, sized at a quarter of RAM, and leaves a
// guest with a swap of its own alone.
func TestGuestZramInstall(t *testing.T) {
	s := guestGuardInstall(vmRateLimits{DiskMBps: 200})
	if !strings.Contains(s, "swapon -p 100 /dev/zram0") || !strings.Contains(s, "$((mt / 4))") || !strings.Contains(s, `"$(wc -l < /proc/swaps)" -le 1`) {
		t.Fatalf("install lacks the zram swap")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	if out, err := exec.Command("sh", "-n", "-c", guestZram).CombinedOutput(); err != nil {
		t.Errorf("sh -n: %v %s", err, out)
	}
}

// proc writes a fake process: comm, parent, resident pages, oom_score_adj and
// the kernel's oom_score for it.
func proc(t *testing.T, root, pid, comm, ppid string, pages int, adj, score string) {
	t.Helper()
	writeFile(t, root, "proc/"+pid+"/comm", comm+"\n")
	writeFile(t, root, "proc/"+pid+"/stat", pid+" ("+comm+") S "+ppid+" "+pid+" "+pid+" 0 -1\n")
	writeFile(t, root, "proc/"+pid+"/statm", fmt.Sprintf("900000 %d 10 1 0 0 0\n", pages))
	writeFile(t, root, "proc/"+pid+"/oom_score_adj", adj+"\n")
	writeFile(t, root, "proc/"+pid+"/oom_score", score+"\n")
}

var memTicks = []string{"PT_GUARD_MEM_ON_SECS=1", "PT_GUARD_MEM_FREEZE_SECS=1", "PT_GUARD_MEM_KILL_SECS=1"}

// A big unmarked hog beside someone's own browser, whose renderers and GPU
// process are marked to go first: the hog is slowed, paused and killed as
// ever, and the browser, outside its tree, is never touched.
func TestPtGuardLeavesMarkedBystandersAlone(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "91", "chromium", "1", 26000, "0", "700")
	proc(t, root, "92", "chromium", "91", 26000, "300", "1005")
	proc(t, root, "93", "chromium", "91", 26000, "200", "905")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n88\n91\n92\n93\n")
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want only node (77)", got)
	}
	if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, "chromium") || !strings.Contains(ev, "slowed node (pid 77)") {
		t.Errorf("events:\n%s", ev)
	}
}

// A runaway that set its own oom_score_adj to -1000 is still the guard's
// victim.
func TestPtGuardStopsAnOomDisabledRunaway(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	writeFile(t, root, "proc/77/oom_score_adj", "-1000\n")
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want the runaway node (77)", got)
	}
}

// nap makes the guard's one-second nap move a fake clock: uptime one second
// on, the memory "full" total on by $inc microseconds and avg10 to $avg, both
// set by step, a shell snippet that sees $R, $n (naps so far) and $avg.
func nap(t *testing.T, root, step string) {
	t.Helper()
	writeFile(t, root, "run/pt/clock", "0 0 70")
	writeFile(t, root, "proc/pressure/memory", "some avg10=70.00 avg60=40.00 avg300=9.00 total=1\nfull avg10=70.00 avg60=30.00 avg300=8.00 total=0\n")
	writeFile(t, root, "run/pt/sleep", fmt.Sprintf(`#!/bin/sh
R=%[1]s
read -r up _ < $R/proc/uptime
echo "$((${up%%.*} + 1)).00 1.0" > $R/proc/uptime
read -r n tot avg < $R/run/pt/clock
inc=0
%[2]s
n=$((n + 1)) tot=$((tot + inc))
echo "$n $tot $avg" > $R/run/pt/clock
printf 'some avg10=70.00 avg60=40.00 avg300=9.00 total=1\nfull avg10=%%s.00 avg60=30.00 avg300=8.00 total=%%s\n' $avg $tot > $R/proc/pressure/memory
exec sleep "$1"
`, root, step))
	if err := os.Chmod(filepath.Join(root, "run/pt/sleep"), 0o755); err != nil {
		t.Fatal(err)
	}
}

// decayAfterKill: tasks stall 90% of the time and avg10 reads 70% until a
// kill; then the stall ends and avg10 decays as the kernel's does over its
// 10 s, scaled to a 3 s trigger (x0.72 a second): still 26% when the 3 s
// after the kill are over.
const decayAfterKill = `if [ -e $R/run/pt/killed ]; then avg=$((avg * 72 / 100)); else inc=900000 avg=70; fi`

// A browser, in the shape it has in the image: the server (node) started
// Chromium, whose renderers and GPU process are marked to go first and
// together hold more than the pick. Whether the browser process or the server
// is the pick, the heaviest renderer is killed at once and nothing is slowed.
func TestPtGuardKillsTheHeaviestTabOfAPickedBrowser(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name            string
		server, browser int
		pick, pickComm  string
	}{
		{"the browser process is the pick", 32768, 153600, "90", "chromium"},
		{"the server is the pick", 307200, 25600, "77", "node"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			proc(t, root, "77", "node", "1", c.server, "0", "700")
			proc(t, root, "90", "chromium", "77", c.browser, "0", "780")
			proc(t, root, "91", "chromium", "90", 128000, "300", "1008")
			proc(t, root, "92", "chromium", "90", 140800, "300", "1016")
			proc(t, root, "93", "chromium", "90", 76800, "200", "906")
			proc(t, root, "94", "chromium", "90", 4096, "300", "1300") // small: not worth a tab
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n90\n91\n92\n93\n94\n")
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=1"}, memTicks...)...)
			if got := readFile(t, root, "run/pt/killed"); got != "KILL 92" {
				t.Errorf("killed %q, want the heaviest tab (92)", got)
			}
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
				t.Errorf("pt-hog holds %q: something was slowed", got)
			}
			want := "stopped chromium (pid 92, 0.5 GB), a part of " + c.pickComm + " (pid " + c.pick + ") its program marks as the first to give up memory."
			if ev := readFile(t, root, "run/pt/events"); !strings.Contains(ev, want) {
				t.Errorf("events lack %q:\n%s", want, ev)
			}
		})
	}
}

// A browser in the shape the current image runs it (the supervisor shell
// started Chromium, whose zygote forks the tabs; the CDP server is a sibling)
// with two heavy tabs stalled and a new tab paging itself in: the new tab
// grows fastest and is the pick, but it is small (or not yet marked), so
// nothing in its own tree is worth a kill. The browser's heaviest tab is
// killed at once instead and nothing is slowed. Before, the new tab was
// slowed, paused and killed a minute later while the heavy tabs held the
// stall (release gate browsers.memory_pressure, 2026-11-27).
func TestPtGuardKillsTheHeaviestTabWhenANewTabIsThePick(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct{ name, adj string }{
		{"a small marked tab", "300"},
		{"a tab not yet marked", "0"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			proc(t, root, "70", "sh", "1", 256, "0", "666")
			proc(t, root, "80", "node", "70", 12800, "0", "670")
			proc(t, root, "90", "chromium", "70", 25600, "0", "680")
			proc(t, root, "91", "chromium", "90", 12800, "0", "670")
			proc(t, root, "92", "chromium", "91", 153600, "300", "1010")
			proc(t, root, "93", "chromium", "91", 179200, "300", "1012")
			proc(t, root, "95", "chromium", "91", 8192, c.adj, "900")
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n70\n80\n90\n91\n92\n93\n95\n")
			// The new tab grows 4 MiB every second; the stalled ones do not.
			// The stall ends with the kill.
			nap(t, root, decayAfterKill+`; echo "900000 $((8192 + (n + 1) * 1024)) 10 1 0 0 0" > $R/proc/95/statm`)
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=2"}, memTicks...)...)
			if got := readFile(t, root, "run/pt/killed"); got != "KILL 93" {
				t.Errorf("killed %q, want the browser's heaviest tab (93)", got)
			}
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
				t.Errorf("pt-hog holds %q: something was slowed", got)
			}
			want := "stopped chromium (pid 93, 0.7 GB), a part of chromium (pid 90) its program marks as the first to give up memory."
			if ev := readFile(t, root, "run/pt/events"); !strings.Contains(ev, want) || strings.Contains(ev, "slowed") {
				t.Errorf("events lack %q or slowed something:\n%s", want, ev)
			}
		})
	}
}

// A browser in the shape the image runs it, its CDP proxy (node, a sibling of
// Chromium under the supervisor shell) small and growing fastest as it pages
// itself back in while the heavy tabs sit stalled. The proxy holds less than
// pt-hog's ceiling, so moved there it would not be slowed, and nothing it
// started is a tab: it is never the one acted on. The biggest process that
// can be slowed is judged instead, and the browser's heaviest tab is killed
// (rig 2026-11-30: the proxy was slowed, paused and killed, every client
// disconnected, and the browser read unresponsive with its heavy tabs still
// open). When no process is big enough to be slowed at all, the heaviest
// marked process in the work is killed instead (one mostly swapped out).
func TestPtGuardNeverActsOnAPickTooSmallToSlow(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name    string
		swapped bool // the tabs are mostly in swap: nothing resident is over the ceiling
		want    string
	}{
		{"the tabs are resident", false, "stopped chromium (pid 93, 0.7 GB), which its program marks as the first to give up memory."},
		{"the tabs are in swap", true, "stopped chromium (pid 93, 0.5 GB), which its program marks as the first to give up memory."},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			proc(t, root, "70", "sh", "1", 256, "0", "666")
			proc(t, root, "80", "node", "70", 2560, "0", "670")
			proc(t, root, "90", "chromium", "70", 12800, "0", "680")
			proc(t, root, "91", "chromium", "90", 6400, "0", "670")
			proc(t, root, "92", "chromium", "91", 153600, "300", "1010")
			proc(t, root, "93", "chromium", "91", 179200, "300", "1012")
			if c.swapped {
				for _, p := range []string{"92", "93"} {
					writeFile(t, root, "proc/"+p+"/statm", "900000 8192 10 1 0 0 0\n")
				}
				writeFile(t, root, "proc/92/status", "VmRSS:\t32768 kB\nVmSwap:\t409600 kB\n")
				writeFile(t, root, "proc/93/status", "VmRSS:\t32768 kB\nVmSwap:\t460800 kB\n")
			}
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n70\n80\n90\n91\n92\n93\n")
			// The proxy grows 4 MiB every second; the stalled tabs do not.
			nap(t, root, decayAfterKill+`; [ -e $R/proc/80 ] && echo "900000 $((2560 + (n + 1) * 1024)) 10 1 0 0 0" > $R/proc/80/statm`)
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=2"}, memTicks...)...)
			if got := readFile(t, root, "run/pt/killed"); got != "KILL 93" {
				t.Errorf("killed %q, want the browser's heaviest tab (93)", got)
			}
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
				t.Errorf("pt-hog holds %q: something was slowed", got)
			}
			ev := readFile(t, root, "run/pt/events")
			if !strings.Contains(ev, c.want) || strings.Contains(ev, "node") || strings.Contains(ev, "slowed") {
				t.Errorf("events lack %q, or name the proxy or slowed something:\n%s", c.want, ev)
			}
		})
	}
}

// A browser's tabs stalled under a full memory stall, beside the image's
// once-a-second loop whose fresh sleep is still paging itself in: the sleep
// is the only process that grows (512 KiB), and it is no hog. The pick falls
// to the biggest, the heaviest tab is killed, and nothing is slowed. Before,
// the sleep was slowed and the stall went on (release gate
// browsers.large_screenshot, 2026-11-30: "slowed sleep (pid 1108), which
// holds 0.0 GB", and the capture hung 90 s).
func TestPtGuardDoesNotPickASleepPagingIn(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "70", "sh", "1", 256, "0", "666")
	proc(t, root, "80", "node", "70", 12800, "0", "670")
	proc(t, root, "90", "chromium", "70", 25600, "0", "680")
	proc(t, root, "91", "chromium", "90", 12800, "0", "670")
	proc(t, root, "92", "chromium", "91", 153600, "300", "1010")
	proc(t, root, "93", "chromium", "91", 179200, "300", "1012")
	proc(t, root, "96", "sleep", "70", 32, "0", "600")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "70\n80\n90\n91\n92\n93\n96\n")
	nap(t, root, decayAfterKill+`; echo "900000 $((32 + (n + 1) * 128)) 10 1 0 0 0" > $R/proc/96/statm`)
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=2"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 93" {
		t.Errorf("killed %q, want the browser's heaviest tab (93)", got)
	}
	if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
		t.Errorf("pt-hog holds %q: something was slowed", got)
	}
	if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, "sleep") || strings.Contains(ev, "slowed") {
		t.Errorf("events touch the sleep or slowed something:\n%s", ev)
	}
}

// A headful browser in the shape its supervisor runs it: beside Chromium, the
// display server it draws on (Xvfb, the biggest process here and unmarked)
// and the window manager. The display is never the pick: slowing it stalls
// every tab and killing it takes the browser down. The browser's heaviest tab
// is killed instead, and nothing is slowed.
func TestPtGuardNeverPicksTheDisplayOfAHeadfulBrowser(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "70", "sh", "1", 256, "0", "666")
	proc(t, root, "75", "Xvfb", "70", 307200, "0", "700")
	proc(t, root, "76", "openbox", "70", 2560, "0", "666")
	proc(t, root, "90", "chromium", "70", 25600, "0", "680")
	proc(t, root, "91", "chromium", "90", 12800, "0", "670")
	proc(t, root, "92", "chromium", "91", 153600, "300", "1010")
	proc(t, root, "93", "chromium", "91", 179200, "300", "1012")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "70\n75\n76\n90\n91\n92\n93\n")
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=1"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 93" {
		t.Errorf("killed %q, want the browser's heaviest tab (93)", got)
	}
	if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
		t.Errorf("pt-hog holds %q: something was slowed", got)
	}
	if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, "Xvfb") || strings.Contains(ev, "openbox") {
		t.Errorf("events touch the display:\n%s", ev)
	}
}

// A pick that is the only process of its program (a runaway python3 under a
// shell) finds nothing to climb to: it is slowed as ever, and a browser it
// did not start is never touched.
func TestPtGuardDoesNotClimbPastTheProgram(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "70", "sh", "1", 256, "0", "666")
	proc(t, root, "77", "python3", "70", 307200, "0", "700")
	proc(t, root, "90", "chromium", "70", 25600, "0", "680")
	proc(t, root, "92", "chromium", "90", 179200, "300", "1012")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n70\n77\n90\n92\n")
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want only the runaway (77)", got)
	}
}

// An agent leaking 1.2 GB that started a browser with a few small tabs: the
// tabs together hold far less than the agent, so it is the hog, slowed,
// paused and killed as ever, and no tab is touched.
func TestPtGuardSlowsAHogWhoseTabsAreSmall(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "77", "python3", "1", 307200, "0", "700")
	proc(t, root, "90", "chromium", "77", 12800, "0", "670")
	proc(t, root, "91", "chromium", "90", 17920, "300", "1004")
	proc(t, root, "92", "chromium", "90", 21760, "300", "1005")
	proc(t, root, "93", "chromium", "90", 25600, "300", "1006")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n88\n90\n91\n92\n93\n")
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want only the agent (77)", got)
	}
	if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, "chromium") || !strings.Contains(ev, "slowed python3 (pid 77)") {
		t.Errorf("events:\n%s", ev)
	}
}

// One tab was the hog and its kill ended the stall, while avg10 still reads
// 48%: no other tab is killed.
func TestPtGuardKillsOneTabWhenThatEndsTheStall(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "77", "node", "1", 12800, "0", "670")
	proc(t, root, "90", "chromium", "77", 25600, "0", "680")
	proc(t, root, "91", "chromium", "90", 25600, "300", "1005")
	proc(t, root, "92", "chromium", "90", 307200, "300", "1150")
	proc(t, root, "93", "chromium", "90", 25600, "300", "1005")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n90\n91\n92\n93\n")
	nap(t, root, decayAfterKill)
	runGuard(t, root, "PT_GUARD_TICKS=14", "PT_GUARD_MEM_ON_SECS=3", "PT_GUARD_MEM_FREEZE_SECS=1", "PT_GUARD_MEM_KILL_SECS=1")
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 92" {
		t.Errorf("killed %q, want only the heavy tab (92)", got)
	}
}

// The heaviest tab is killed and the stall goes on, but the tabs left hold
// less than the pick: the pick is the hog now, and is slowed as ever.
func TestPtGuardFallsBackToTheHogOnceItsTabsAreSmall(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "77", "node", "1", 262144, "0", "700")
	proc(t, root, "90", "chromium", "77", 12800, "0", "670")
	proc(t, root, "91", "chromium", "90", 153600, "300", "1010")
	proc(t, root, "92", "chromium", "90", 179200, "300", "1012")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n90\n91\n92\n")
	nap(t, root, "inc=900000")
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=2"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 92" {
		t.Errorf("killed %q, want the heaviest tab (92) alone", got)
	}
	if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "77" {
		t.Errorf("pt-hog holds %q, want the server (77) slowed", got)
	}
}

// After a tab kill the stall comes back in bursts, 50% and 15% of each
// second in turn (33% over the window): the next heavy tab is killed when the
// window after the kill ends.
func TestPtGuardKillsTheNextTabOnABurstyStall(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "77", "node", "1", 12800, "0", "670")
	proc(t, root, "90", "chromium", "77", 25600, "0", "680")
	proc(t, root, "91", "chromium", "90", 262144, "300", "1140")
	proc(t, root, "92", "chromium", "90", 307200, "300", "1150")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n90\n91\n92\n")
	nap(t, root, `avg=35; if [ $((n % 2)) = 0 ]; then inc=500000; else inc=150000; fi`)
	runGuard(t, root, "PT_GUARD_TICKS=9", "PT_GUARD_MEM_ON_SECS=3", "PT_GUARD_MEM_FREEZE_SECS=1", "PT_GUARD_MEM_KILL_SECS=1")
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 92\nKILL 91" {
		t.Errorf("killed %q, want the heavy tab (92), then the next (91)", got)
	}
}

// After the window that follows a tab kill, the trigger is avg10's again: a
// stall avg10 keeps reporting (the counter here does not move) is acted on
// MEM_ON_SECS later, as before.
func TestPtGuardIsBackOnAvg10AfterTheWindow(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		ticks string
		want  string
	}{
		{"8", "KILL 92"},           // the window, then avg10 not yet held MEM_ON_SECS
		{"11", "KILL 92\nKILL 91"}, // avg10 held MEM_ON_SECS after the window
	} {
		t.Run(c.ticks+" ticks", func(t *testing.T) {
			root := memRoot(t)
			proc(t, root, "77", "node", "1", 12800, "0", "670")
			proc(t, root, "90", "chromium", "77", 25600, "0", "680")
			proc(t, root, "91", "chromium", "90", 262144, "300", "1140")
			proc(t, root, "92", "chromium", "90", 307200, "300", "1150")
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n90\n91\n92\n")
			nap(t, root, `avg=48; [ -e $R/run/pt/killed ] || inc=900000`)
			runGuard(t, root, "PT_GUARD_TICKS="+c.ticks, "PT_GUARD_MEM_ON_SECS=3", "PT_GUARD_MEM_FREEZE_SECS=1", "PT_GUARD_MEM_KILL_SECS=1")
			if got := readFile(t, root, "run/pt/killed"); got != c.want {
				t.Errorf("killed %q, want %q", got, c.want)
			}
		})
	}
}

// The hog is killed and the pressure stays, from something the guard cannot
// reach: no idle bystander is picked after it.
func TestPtGuardDoesNotPickIdleBystandersAfterAKill(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=8"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want only node (77)", got)
	}
	if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, "eslint") {
		t.Errorf("an idle bystander was picked after the hog went:\n%s", ev)
	}
}

// The hog is killed and a second one is growing: it is picked.
func TestPtGuardPicksAGrowingSecondHog(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	// The guard's nap; once the first hog is killed, eslint grows 128 MiB per second.
	writeFile(t, root, "run/pt/sleep", fmt.Sprintf(`#!/bin/sh
if [ -e %[1]s/run/pt/killed ]; then
  read -r a b rest < %[1]s/proc/88/statm
  echo "$a $((b + 32768)) $rest" > %[1]s/proc/88/statm
fi
exec sleep "$1"
`, root))
	if err := os.Chmod(filepath.Join(root, "run/pt/sleep"), 0o755); err != nil {
		t.Fatal(err)
	}
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=6"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want node (77)", got)
	}
	if ev := readFile(t, root, "run/pt/events"); !strings.Contains(ev, "slowed eslint (pid 88)") {
		t.Errorf("the growing second hog was not picked:\n%s", ev)
	}
}

// member writes a fake process of process group pgid: its comm, stat (parent,
// group), resident size and oom_score_adj.
func member(t *testing.T, root, pid, comm, ppid, pgid string, pages int, adj string) {
	t.Helper()
	writeFile(t, root, "proc/"+pid+"/comm", comm+"\n")
	writeFile(t, root, "proc/"+pid+"/stat", pid+" ("+comm+") S "+ppid+" "+pgid+" "+pgid+" 0 -1\n")
	writeFile(t, root, "proc/"+pid+"/statm", fmt.Sprintf("900000 %d 10 1 0 0 0\n", pages))
	writeFile(t, root, "proc/"+pid+"/oom_score_adj", adj+"\n")
	writeFile(t, root, "proc/"+pid+"/oom_score", "500\n")
}

// Many middling processes of one command (a script that starts 40 CLIs in the
// background, prod 2026-11-28) fill the box together, and no single one is
// the hog: slowing or killing one at a time never ends the stall. The guard
// takes the command's whole process group: slowed, paused, then every process
// in it killed, never its shell, and never the processes of another group (a
// daemon and its model process, smaller together).
func TestPtGuardStopsAWholeCommandGroup(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	member(t, root, "214", "bash", "1", "214", 1000, "0")
	member(t, root, "260", "kortix-agent", "214", "214", 153600, "0") // 600 MB
	member(t, root, "336", "claude", "260", "214", 76800, "0")        // 300 MB
	member(t, root, "700", "bash", "260", "700", 1000, "0")
	work := "214\n260\n336\n700\n"
	for i := 0; i < 6; i++ {
		pid := fmt.Sprint(701 + i)
		member(t, root, pid, "kortix", "700", "700", 262144, "0") // 1 GiB each
		work += pid + "\n"
	}
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work)
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)

	killed := strings.Fields(strings.ReplaceAll(readFile(t, root, "run/pt/killed"), "KILL", ""))
	sort.Strings(killed)
	if want := []string{"701", "702", "703", "704", "705", "706"}; strings.Join(killed, " ") != strings.Join(want, " ") {
		t.Errorf("killed %v, want the 6 processes of the command group (701-706)", killed)
	}
	ev := readFile(t, root, "run/pt/events")
	for _, want := range []string{
		"slowed the 6 processes of kortix's group (pgid 700), which hold 6.4 GB together",
		"stopped the 6 processes of kortix's group (pgid 700, 6.4 GB) so the box stays usable",
	} {
		if !strings.Contains(ev, want) {
			t.Errorf("events lack %q:\n%s", want, ev)
		}
	}
	if strings.Contains(ev, "claude") || strings.Contains(ev, "kortix-agent") {
		t.Errorf("another group was named:\n%s", ev)
	}
}

// A group whose processes mark themselves to go first (a browser's tabs) is
// left to the tab rule, never taken whole; a group that holds less than twice
// the single pick is not the hog either: the pick alone is, as before.
func TestPtGuardTakesNoMarkedOrSmallGroup(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	// node (77) holds 30 GB alone in memRoot. A marked group of 3 x 15 GB and
	// an unmarked group of 2 x 20 GB (40 GB < 2 x 30 GB) beside it.
	member(t, root, "800", "sh", "1", "800", 1000, "0")
	member(t, root, "801", "chromium", "800", "800", 3932160, "300")
	member(t, root, "802", "chromium", "800", "800", 3932160, "300")
	member(t, root, "803", "chromium", "800", "800", 3932160, "300")
	member(t, root, "900", "sh", "1", "900", 1000, "0")
	member(t, root, "901", "python3", "900", "900", 5242880, "0")
	member(t, root, "902", "python3", "900", "900", 5242880, "0")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n88\n800\n801\n802\n803\n900\n901\n902\n")
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 77" {
		t.Errorf("killed %q, want only node (77)", got)
	}
	if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, "group") {
		t.Errorf("a group was taken:\n%s", ev)
	}
}

// A command whose processes are each too small to be slowed alone still fills
// the box together: the pick is too small, nothing bigger or marked stands in,
// and the group is taken whole, never the small pick by itself.
func TestPtGuardTakesAGroupOfPicksTooSmallToSlow(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	member(t, root, "700", "bash", "1", "700", 1000, "0")
	work := "700\n"
	for i := 0; i < 6; i++ {
		pid := fmt.Sprint(701 + i)
		member(t, root, pid, "worker", "700", "700", 10240, "0") // 40 MiB each
		work += pid + "\n"
	}
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work)
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=2"}, memTicks...)...)
	ev := readFile(t, root, "run/pt/events")
	if want := "slowed the 6 processes of worker's group (pgid 700)"; !strings.Contains(ev, want) {
		t.Errorf("events lack %q:\n%s", want, ev)
	}
	if strings.Contains(ev, "slowed worker (pid") {
		t.Errorf("a pick too small to slow was slowed alone:\n%s", ev)
	}
}

// A group that is still working fills the box again as soon as it is thawed:
// paused, the stall is gone; released, it is back (the lane, 2026-12-01: 243
// processes of one command were slowed, paused and released, and the ladder
// would only ever pause them again). Caught again after a release, the group
// is stopped at once.
func TestPtGuardStopsAGroupThatFillsTheBoxAgain(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	member(t, root, "214", "bash", "1", "214", 1000, "0")
	member(t, root, "260", "kortix-agent", "214", "214", 153600, "0")
	member(t, root, "700", "bash", "260", "700", 1000, "0")
	work := "214\n260\n700\n"
	for i := 0; i < 6; i++ {
		pid := fmt.Sprint(701 + i)
		member(t, root, pid, "kortix", "700", "700", 262144, "0")
		work += pid + "\n"
	}
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work)
	writeFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.freeze", "0\n")
	// Stalled while the group runs, calm while it is paused, calm once it is
	// gone. The fake cgroup.procs keeps only the last pid written, so each tick
	// puts the real membership back, as the kernel keeps it across moves.
	nap(t, root, `if [ -e $R/run/pt/killed ] || [ "$(cat $R/sys/fs/cgroup/pt-hog/cgroup.freeze 2>/dev/null)" = 1 ]; then avg=0; else avg=60 inc=600000; fi
printf '214\n260\n700\n701\n702\n703\n704\n705\n706\n' > $R/sys/fs/cgroup/pt-work/cgroup.procs`)
	runGuard(t, root, "PT_GUARD_TICKS=12", "PT_GUARD_MEM_ON_SECS=1", "PT_GUARD_MEM_FREEZE_SECS=1", "PT_GUARD_MEM_KILL_SECS=30", "PT_GUARD_MEM_OFF_SECS=2")

	killed := strings.Fields(strings.ReplaceAll(readFile(t, root, "run/pt/killed"), "KILL", ""))
	sort.Strings(killed)
	if want := []string{"701", "702", "703", "704", "705", "706"}; strings.Join(killed, " ") != strings.Join(want, " ") {
		t.Errorf("killed %v, want the 6 processes of the command group once (701-706)", killed)
	}
	ev := readFile(t, root, "run/pt/events")
	for _, want := range []string{
		"slowed the 6 processes of kortix's group (pgid 700)",
		"runs at full speed again",
		"stopped the 6 processes of kortix's group (pgid 700, 6.4 GB), which filled it again after a pause",
	} {
		if !strings.Contains(ev, want) {
			t.Errorf("events lack %q:\n%s", want, ev)
		}
	}
}
