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

// The dirty limits are held to the guest's RAM too: 15 % and 5 % of
// MemTotal. A 512 MB guest's were 1 GiB and 128 MiB (sized to an unlimited
// disk), more than its RAM, and a 170 MB upload's join ran it out of memory
// with ~90 MB dirty or under writeback (Dev 2026-12-11). A 64 GB guest keeps
// the disk's. An org's own disk rate (scriptFrom) is held the same way.
func TestGuestWritebackHeldToTheRAM(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name     string
		memK     int64
		from     bool
		hard, bg string
	}{
		{"a 512 MB guest", 470180, false, "72219648", "24073216"},
		{"a 64 GB guest", 66700008, false, "1000000000", "125000000"},
		{"a 512 MB guest at an org's rate", 470180, true, "72219648", "24073216"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			writeFile(t, root, "proc/meminfo", fmt.Sprintf("MemTotal:       %d kB\nMemFree:  1 kB\n", c.memK))
			writeFile(t, root, "proc/sys/vm/dirty_bytes", "1000000000")
			writeFile(t, root, "proc/sys/vm/dirty_background_bytes", "125000000")
			writeFile(t, root, "proc/sys/vm/dirty_expire_centisecs", "500")
			writeFile(t, root, "proc/sys/vm/dirty_writeback_centisecs", "100")
			w := guestWritebackFor(vmRateLimits{}) // no disk limit: 1 GB and 125 MB
			s := w.script()
			if c.from {
				s = guestWritebackFor(vmRateLimits{DiskMBps: 5000}).scriptFrom(w)
			}
			run := func() string {
				out, err := exec.Command("sh", "-c", "R="+root+"\n"+s).CombinedOutput()
				if err != nil {
					t.Fatalf("%v: %s", err, out)
				}
				return string(out)
			}
			run()
			if got := readFile(t, root, "proc/sys/vm/dirty_bytes"); got != c.hard {
				t.Errorf("dirty_bytes %s, want %s", got, c.hard)
			}
			if got := readFile(t, root, "proc/sys/vm/dirty_background_bytes"); got != c.bg {
				t.Errorf("dirty_background_bytes %s, want %s", got, c.bg)
			}
			if out := run(); out != "" {
				t.Errorf("steady state said %q", out)
			}
		})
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

// quietRoot is a fake guest with no pressure and its cgroups made, RAM memK.
func quietRoot(t *testing.T, memK int64) string {
	t.Helper()
	root := t.TempDir()
	cg := "sys/fs/cgroup/"
	writeFile(t, root, cg+"cgroup.subtree_control", "")
	writeFile(t, root, cg+"cgroup.procs", "1\n")
	writeFile(t, root, "proc/1/comm", "pt-init\n")
	writeFile(t, root, "proc/uptime", "123.45 1.0\n")
	writeFile(t, root, "proc/pressure/io", "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n")
	writeFile(t, root, "proc/meminfo", fmt.Sprintf("MemTotal:       %d kB\n", memK))
	writeFile(t, root, "run/pt/.keep", "")
	for _, g := range []string{"pt-control", "pt-work"} {
		writeFile(t, root, cg+g+"/cgroup.procs", "")
	}
	return root
}

// pt-control's memory.min follows what its processes themselves use there
// (memory.stat anon + file_mapped + kernel, plus 64 MiB), never the page cache
// charged to the group and mapped by no one (in its memory.current), between
// the floor (the smaller of 256 MiB and 1/8 of RAM) and the smaller of 1 GiB
// and 1/16 of RAM; and its swap is off. On a 512 MB Dev guest a fixed 256 MiB
// floor, and following memory.current, held a 170 MB upload's page cache out
// of reclaim until the kernel killed the agent mid-exec (2026-12-11).
func TestPtGuardControlMemoryFollowsItsProcesses(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name         string
		own, current int64 // what pt-control's processes use (anon+file_mapped+kernel); its memory.current
		memK         int64
		want         string
	}{
		{"its processes plus headroom", 500 << 20, 2 << 30, 66700008, "591396864"},
		{"page cache charged to the group is not protected", 10 << 20, 2 << 30, 66700008, "268435456"},
		{"capped at 1 GiB", 2 << 30, 2 << 30, 66700008, "1073741824"},
		{"capped at a sixteenth of a 4 GiB guest", 500 << 20, 500 << 20, 4194304, "268435456"},
		{"an eighth of a 512 MB guest", 121 << 20, 300 << 20, 470180, "60183040"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := quietRoot(t, c.memK)
			cg := "sys/fs/cgroup/"
			writeFile(t, root, cg+"pt-control/memory.current", fmt.Sprintf("%d\n", c.current))
			// own split three ways; the rest of memory.current is page cache no one maps.
			anon, mapped := c.own/2, c.own/4
			writeFile(t, root, cg+"pt-control/memory.stat", fmt.Sprintf("anon %d\nfile %d\nkernel %d\nshmem 0\nfile_mapped %d\nfile_dirty 0\n",
				anon, c.current-c.own+mapped, c.own-anon-mapped, mapped))
			runGuard(t, root, "PT_GUARD_ONCE=1")
			if got := readFile(t, root, cg+"pt-control/memory.min"); got != c.want {
				t.Errorf("memory.min %s, want %s", got, c.want)
			}
			if got := readFile(t, root, cg+"pt-control/memory.swap.max"); got != "0" {
				t.Errorf("memory.swap.max %q, want 0", got)
			}
		})
	}
}

// pt-ka in pt-work, where a current agent starts every exec (the host starts
// pt-ka through one), moves to pt-control and to oom_score_adj -900: below
// every command, above the agent (-999, set by the agent itself). A user's
// ptxp there stays (it is also a command a user runs), as does the work, and
// nothing else's oom_score_adj is touched.
func TestPtGuardTakesItsControlProcessesOutOfTheWork(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := quietRoot(t, 470180)
	cg := "sys/fs/cgroup/"
	writeFile(t, root, cg+"pt-work/cgroup.procs", "77\n78\n79\n")
	writeFile(t, root, "proc/79/comm", "ptxp\n")
	writeFile(t, root, "proc/77/comm", "pt-ka\n")
	writeFile(t, root, "proc/77/oom_score_adj", "0\n")
	writeFile(t, root, "proc/78/comm", "node\n")
	writeFile(t, root, "proc/78/oom_score_adj", "0\n")
	runGuard(t, root, "PT_GUARD_ONCE=1")
	if got := readFile(t, root, cg+"pt-control/cgroup.procs"); got != "77" {
		t.Errorf("pt-control holds %q, want pt-ka (77)", got)
	}
	if got := readFile(t, root, "proc/77/oom_score_adj"); got != "-900" {
		t.Errorf("pt-ka's oom_score_adj %q, want -900", got)
	}
	if got := readFile(t, root, "proc/78/oom_score_adj"); got != "0" {
		t.Errorf("the work's oom_score_adj %q, want 0", got)
	}
	if got := readFile(t, root, cg+"pt-work/cgroup.procs"); got != "77\n78\n79" {
		t.Errorf("pt-work was rewritten: %q", got)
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
	for name, src := range map[string]string{"guard": ptGuardScript, "install": guestBaselineScript("")} {
		if out, err := exec.Command("sh", "-n", "-c", src).CombinedOutput(); err != nil {
			t.Errorf("%s: sh -n: %v %s", name, err, out)
		}
	}
}

// The guard learns it runs in a browser from the create's env the host wrote
// to /etc/pt-env (every browser create sets PT_BROWSER_START), on every
// baseline run: a restored browser resumes the template's guard, whose kind
// was the builder's. Another guest is told nothing, and a run that changes
// nothing prints nothing.
func TestGuestGuardKindFollowsTheCreateEnv(t *testing.T) {
	if !strings.Contains(guestGuardInstall(vmRateLimits{DiskMBps: 200}), guestGuardKind) {
		t.Fatalf("the install does not write the guard's kind")
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	run := func(root string) string {
		out, err := exec.Command("sh", "-c", "R="+root+"\n"+guestGuardKind).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	for _, c := range []struct {
		name, env, before, want, says string
	}{
		{"a browser restored from a template whose guard knew nothing", "PT_BROWSER_START=1\nPT_BROWSER_UA=!b64!TW96aWxsYQ==\n", "", "browser", "guard kind: browser"},
		{"a browser already known", "PT_BROWSER_START=1\n", "browser", "browser", ""},
		{"a box with env of its own", "NODE_ENV=production\nMY_PT_BROWSER_X=1\n", "", "", ""},
		// The control plane rewrites /etc/pt-env (O_TRUNC) right after a restore:
		// a read that lands in between must not clear what the host set.
		{"an empty read while the env is rewritten", "\n", "browser", "browser", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := t.TempDir()
			writeFile(t, root, "run/pt/.keep", "")
			if c.env != "" {
				writeFile(t, root, "etc/pt-env", strings.TrimPrefix(c.env, "\n"))
			}
			if c.before != "" {
				writeFile(t, root, "run/pt/guard.kind", c.before+"\n")
			}
			if got := run(root); got != c.says {
				t.Errorf("said %q, want %q", got, c.says)
			}
			if got := readFile(t, root, "run/pt/guard.kind"); got != c.want {
				t.Errorf("guard.kind %q, want %q", got, c.want)
			}
		})
	}
}

// The host's own write of a restored browser's env tells the guard it is a
// browser in the same exec, so it never depends on reading /etc/pt-env back
// while the control plane rewrites it. Any other env writes no kind, and the
// write never fails for it.
func TestGuestEnvWriteTellsTheGuardItIsABrowser(t *testing.T) {
	browser := guestEnvWriteScript("UFQ=", map[string]string{"PT_BROWSER_START": "1", "PT_BROWSER_UA": "x"})
	other := guestEnvWriteScript("UFQ=", map[string]string{"NODE_ENV": "production", "MY_PT_BROWSER_X": "1"})
	if !strings.Contains(browser, "base64 -d > /etc/pt-env") || !strings.Contains(browser, "echo browser > /run/pt/guard.kind; } 2>/dev/null || :") {
		t.Errorf("a browser's env write does not set the guard's kind:\n%s", browser)
	}
	if strings.Contains(other, "guard.kind") {
		t.Errorf("another env write sets the guard's kind:\n%s", other)
	}
	for name, src := range map[string]string{"browser": browser, "other": other} {
		if !strings.Contains(src, "mv -f /etc/pt-env.new /etc/pt-env") {
			t.Errorf("%s: the env write is not a temp file and a rename:\n%s", name, src)
		}
	}
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for name, src := range map[string]string{"browser": browser, "other": other} {
		if out, err := exec.Command("sh", "-n", "-c", guestPathPrefix+src).CombinedOutput(); err != nil {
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
		name    string
		memK    int64
		browser bool
		want    int64
	}{
		// 63.6 GiB: minus 1 GiB control, minus a tenth (6.4 GiB).
		{"a 64 GB box", 66700008, false, 66700008*1024 - 1<<30 - 66700008*1024/10},
		// 4 GiB: control 256 MiB (1/16), floor 1 GiB (the minimum).
		{"a 4 GB box", 4194304, false, 4194304*1024 - 256<<20 - 1<<30},
		// 2 GiB: never under half of RAM.
		{"a 2 GB box", 2097152, false, 2097152 * 1024 / 2},
		// A browser guest: the 1 GiB minimum is at most an eighth of RAM. On its
		// 2 GiB: control 256 MiB (its least), floor 256 MiB. Before, the half of RAM
		// above left Chromium 1 GiB, and 8 tabs of 160 MiB thrashed at that ceiling
		// with 700 MB available (e2e 2026-12-03).
		{"a 2 GB browser", 2097152, true, 2097152*1024 - 256<<20 - 256<<20},
		{"a 4 GB browser", 4194304, true, 4194304*1024 - 256<<20 - 512<<20},
		// From 8 GiB an eighth is the 1 GiB minimum itself: as any box.
		{"an 8 GB browser", 8388608, true, 8388608*1024 - 512<<20 - 1<<30},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			if c.browser {
				writeFile(t, root, "run/pt/guard.kind", "browser\n")
			}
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
// open). When the tabs sit mostly swapped out behind the browser process, the
// browser process is judged and its heaviest tab still goes (see weak).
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
		{"the tabs are in swap", true, "stopped chromium (pid 93, 0.5 GB), a part of chromium (pid 90) its program marks as the first to give up memory."},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			writeFile(t, root, "run/pt/guard.kind", "browser\n")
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

// A browser's tabs stalled under a full memory stall while the API's status
// probe (`sh -c 'exec node -e ...'`, one per GET, started by the agent) pages
// itself in: the probe is the only process that grows (8 MiB a second) and
// holds less than pt-hog's ceiling, so slowing it would do nothing. It is
// never slowed. In a browser guest the biggest process is judged instead and
// the heaviest tab goes, as when a tab is the biggest or when the tabs sit
// swapped out behind the browser process. In any other guest (a box running
// its own Chromium for tests) nothing outside the probe's own program is
// touched: nothing happens. Before, the probe was slowed ("slowed node (pid
// 1693), which holds 0.0 GB"), exited, and from then on the guard wanted a
// pick growing 64 MiB a second, which a stalled tab never is: 17 minutes
// unresponsive with nothing taken (e2e 2026-12-03).
func TestPtGuardTakesATabWhenAStatusProbeIsThePick(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name            string
		guest           bool   // a browser guest
		browser, tab    int    // resident pages of the browser process and of each heavy tab
		swappedKB       string // each heavy tab's VmSwap
		want, wantEvent string
	}{
		{"a heavy tab is the biggest", true, 25600, 179200, "0", "KILL 93",
			"stopped chromium (pid 93, 0.7 GB), which its program marks as the first to give up memory."},
		{"the tabs are swapped out behind the browser process", true, 76800, 12800, "600000", "KILL 93",
			"stopped chromium (pid 93, 0.6 GB), a part of chromium (pid 90) its program marks as the first to give up memory."},
		{"not a browser guest", false, 25600, 179200, "0", "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			if c.guest {
				writeFile(t, root, "run/pt/guard.kind", "browser\n")
			}
			proc(t, root, "70", "sh", "1", 256, "0", "666")
			proc(t, root, "80", "node", "70", 12800, "0", "670")
			proc(t, root, "90", "chromium", "70", c.browser, "0", "680")
			proc(t, root, "91", "chromium", "90", 12800, "0", "670")
			proc(t, root, "92", "chromium", "91", c.tab-2560, "300", "1010")
			proc(t, root, "93", "chromium", "91", c.tab, "300", "1012")
			for _, p := range []string{"92", "93"} {
				r := c.tab
				if p == "92" {
					r -= 2560
				}
				writeFile(t, root, "proc/"+p+"/status", fmt.Sprintf("Name:\tchromium\nVmRSS:\t%d kB\nVmSwap:\t%s kB\n", r*4, c.swappedKB))
			}
			proc(t, root, "99", "node", "50", 7680, "0", "650") // the probe, under the agent
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "70\n80\n90\n91\n92\n93\n99\n")
			nap(t, root, decayAfterKill+`; echo "900000 $((7680 + (n + 1) * 2048)) 10 1 0 0 0" > $R/proc/99/statm`)
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=2"}, memTicks...)...)
			if got := readFile(t, root, "run/pt/killed"); got != c.want {
				t.Errorf("killed %q, want %q", got, c.want)
			}
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
				t.Errorf("pt-hog holds %q: something was slowed", got)
			}
			ev := readFile(t, root, "run/pt/events")
			if !strings.Contains(ev, c.wantEvent) || strings.Contains(ev, "slowed") || strings.Contains(ev, "paused") {
				t.Errorf("events lack %q or slowed or paused something:\n%s", c.wantEvent, ev)
			}
			if c.wantEvent == "" && ev != "" {
				t.Errorf("a guest that is not a browser lost something for a probe:\n%s", ev)
			}
		})
	}
}

// The CDP proxy (node, 40 MiB) pages itself back in, 2 MiB a second, and is
// the pick, while every tab is small: 8 renderers of 55 MiB, marked to go
// first, under a 200 MiB browser process. Nothing in the proxy's program is a
// tab, no tab holds more than pt-hog's ceiling, and the browser process holds
// more than its big tabs together. In a browser guest the proxy is never
// slowed, paused or killed (every client would drop): the tab the kernel
// ranks highest goes, however small. In any other guest nothing happens.
// Before, the proxy was slowed, paused and killed (adversarial review of
// #3967, and a rig run 2026-11-30, #3881).
func TestPtGuardNeverSlowsTheProxyWhenEveryTabIsSmall(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name        string
		guest       bool
		big         int // pages of the one bigger tab, 0 for none
		want, event string
	}{
		{"every tab is small", true, 0, "KILL 108",
			"stopped chromium (pid 108, 0.0 GB), a part of chromium (pid 90) its program marks as the first to give up memory."},
		{"the browser process holds more than its one big tab", true, 25600, "KILL 109",
			"stopped chromium (pid 109, 0.1 GB), a part of chromium (pid 90) its program marks as the first to give up memory."},
		{"not a browser guest", false, 0, "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			if c.guest {
				writeFile(t, root, "run/pt/guard.kind", "browser\n")
			}
			proc(t, root, "70", "sh", "1", 256, "0", "666")
			proc(t, root, "80", "node", "70", 10240, "0", "670") // the proxy, 40 MiB
			proc(t, root, "90", "chromium", "70", 51200, "0", "680")
			proc(t, root, "91", "chromium", "90", 2560, "0", "660")
			procs := "70\n80\n90\n91\n"
			for i := 0; i < 8; i++ {
				pid := fmt.Sprint(101 + i)
				proc(t, root, pid, "chromium", "91", 14080, "300", fmt.Sprint(1001+i)) // 55 MiB
				procs += pid + "\n"
			}
			if c.big > 0 {
				proc(t, root, "109", "chromium", "91", c.big, "300", "990") // 100 MiB, ranked lower
				procs += "109\n"
			}
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", procs)
			nap(t, root, decayAfterKill+`; echo "900000 $((10240 + (n + 1) * 512)) 10 1 0 0 0" > $R/proc/80/statm`)
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=2"}, memTicks...)...)
			if got := readFile(t, root, "run/pt/killed"); got != c.want {
				t.Errorf("killed %q, want %q", got, c.want)
			}
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
				t.Errorf("pt-hog holds %q: the proxy was slowed", got)
			}
			ev := readFile(t, root, "run/pt/events")
			if !strings.Contains(ev, c.event) || strings.Contains(ev, "node") {
				t.Errorf("events lack %q or name the proxy:\n%s", c.event, ev)
			}
			if c.event == "" && ev != "" {
				t.Errorf("a guest that is not a browser lost something for a small pick:\n%s", ev)
			}
		})
	}
}

// A process outside the browser was the pick, was slowed and exited while the
// stall went on, and the browser's tabs, stalled, never grow: the guard still
// takes the heaviest tab (the browser marks it to go first), where before it
// waited for a pick growing 64 MiB a second and took nothing for as long as
// the stall lasted. Nothing else is slowed.
func TestPtGuardTakesATabAfterTheSlowedPickExits(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "70", "sh", "1", 256, "0", "666")
	proc(t, root, "77", "python3", "70", 25600, "0", "690")
	proc(t, root, "80", "node", "70", 12800, "0", "670")
	proc(t, root, "90", "chromium", "70", 25600, "0", "680")
	proc(t, root, "91", "chromium", "90", 12800, "0", "670")
	proc(t, root, "92", "chromium", "91", 153600, "300", "1010")
	proc(t, root, "93", "chromium", "91", 179200, "300", "1012")
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "70\n77\n80\n90\n91\n92\n93\n")
	// The guard's nap: python3 grows 4 MiB a second until it is slowed, then
	// exits (its /proc entry goes) and the stall stays at 48%, until a tab is
	// killed.
	writeFile(t, root, "run/pt/sleep", fmt.Sprintf(`#!/bin/sh
R=%[1]s
if grep -qx 77 $R/sys/fs/cgroup/pt-hog/cgroup.procs 2>/dev/null; then rm -rf $R/proc/77
elif [ -d $R/proc/77 ]; then read -r a b rest < $R/proc/77/statm; echo "$a $((b + 1024)) $rest" > $R/proc/77/statm; fi
[ -e $R/run/pt/killed ] && printf 'some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n' > $R/proc/pressure/memory
exec sleep "$1"
`, root))
	if err := os.Chmod(filepath.Join(root, "run/pt/sleep"), 0o755); err != nil {
		t.Fatal(err)
	}
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=5"}, memTicks...)...)
	if got := readFile(t, root, "run/pt/killed"); got != "KILL 93" {
		t.Errorf("killed %q, want the browser's heaviest tab (93) after the slowed pick exited", got)
	}
	ev := readFile(t, root, "run/pt/events")
	for _, want := range []string{
		"slowed python3 (pid 77)",
		"stopped chromium (pid 93, 0.7 GB), which its program marks as the first to give up memory.",
	} {
		if !strings.Contains(ev, want) {
			t.Errorf("events lack %q:\n%s", want, ev)
		}
	}
	if strings.Count(ev, "slowed") != 1 {
		t.Errorf("something besides the first pick was slowed:\n%s", ev)
	}
}

// Forty CLIs of 50 MiB each, started by one script in one process group, fill a
// box (2 GiB together) beside a 60 MiB daemon, the biggest single process: the
// pick is small, so it is never slowed itself, but it is still weighed against
// its group, and the group is slowed, paused and stopped as a whole (prod
// 2026-11-28 with every member under pt-hog's ceiling). The previous head of
// #3967 did nothing and left the box stalled.
func TestPtGuardStopsAGroupOfSmallProcesses(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	member(t, root, "260", "daemon", "1", "260", 15360, "0") // 60 MiB, alone in its group
	member(t, root, "700", "bash", "1", "700", 1000, "0")
	work := "260\n700\n"
	var want []string
	for i := 0; i < 40; i++ {
		pid := fmt.Sprint(701 + i)
		member(t, root, pid, "cli", "700", "700", 12800, "0") // 50 MiB
		work += pid + "\n"
		want = append(want, pid)
	}
	writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work)
	runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
	killed := strings.Fields(strings.ReplaceAll(readFile(t, root, "run/pt/killed"), "KILL", ""))
	sort.Strings(killed)
	sort.Strings(want)
	if strings.Join(killed, " ") != strings.Join(want, " ") {
		t.Errorf("killed %v, want the 40 processes of the group (701-740)", killed)
	}
	ev := readFile(t, root, "run/pt/events")
	for _, w := range []string{
		"slowed the 40 processes of cli's group (pgid 700), which hold 2.0 GB together",
		"stopped the 40 processes of cli's group (pgid 700, 2.0 GB) so the box stays usable",
	} {
		if !strings.Contains(ev, w) {
			t.Errorf("events lack %q:\n%s", w, ev)
		}
	}
	if strings.Contains(ev, "daemon") {
		t.Errorf("the small pick itself was slowed:\n%s", ev)
	}
}

// browserFrame writes a browser as its supervisor runs it (2026-12-03, Dev):
// the supervisor shell (70), the subshell looping the CDP proxy (75), the proxy
// (80: node, parent that shell, uid 1000), the Chromium browser process (90,
// parent the supervisor, uid 1000), its zygote (91) and the tabs under it,
// marked to go first, pid -> resident pages, ranked by pid order and score.
func browserFrame(t *testing.T, root string, proxy, browser int, tabs map[string]int, scores map[string]string) string {
	t.Helper()
	writeFile(t, root, "run/pt/guard.kind", "browser\n")
	proc(t, root, "70", "sh", "1", 256, "0", "666")
	proc(t, root, "75", "sh", "70", 256, "0", "666")
	proc(t, root, "80", "node", "75", proxy, "0", "670")
	writeFile(t, root, "proc/80/status", "Name:\tnode\nUid:\t1000\t1000\t1000\t1000\n")
	proc(t, root, "90", "chromium", "70", browser, "0", "680")
	writeFile(t, root, "proc/90/status", "Name:\tchromium\nUid:\t1000\t1000\t1000\t1000\n")
	proc(t, root, "91", "chromium", "90", 2560, "0", "660")
	work := "70\n75\n80\n90\n91\n"
	for _, pid := range []string{"92", "93", "94"} {
		if pages, ok := tabs[pid]; ok {
			proc(t, root, pid, "chromium", "91", pages, "300", scores[pid])
			work += pid + "\n"
		}
	}
	return work
}

// In a browser guest the browser's own frame, the CDP proxy and the Chromium
// browser process, is never slowed, paused or killed, however big or fast:
// the proxy growing 8 MiB a second past pt-hog's ceiling, a burst of 80 MiB a
// second (a restricted browser's filter buffering a big screenshot frame), a
// proxy holding 100 MiB, or the browser process as the pick. A tab goes
// instead. Before, each was slowed, then paused, then killed: the proxy takes
// every client with it, the browser process the whole session (review of
// #3967).
func TestPtGuardNeverTouchesTheBrowsersFrame(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	tabs3 := map[string]int{"92": 38400, "93": 40960, "94": 35840} // 150, 160, 140 MiB
	scores := map[string]string{"92": "1010", "93": "1012", "94": "1011"}
	for _, c := range []struct {
		name           string
		proxy, browser int
		tabs           map[string]int
		grow           string // the proxy's pages after n+1 naps
		ticks          string
		first          string
	}{
		{"the proxy grows 8 MiB a second past pt-hog's ceiling", 10240, 12800, tabs3, "10240 + (n + 1) * 2048", "8", "KILL 93"},
		{"the proxy bursts 80 MiB a second", 10240, 12800, tabs3, "10240 + (n + 1) * 20480", "3", "KILL 93"},
		{"the proxy holds 100 MiB", 25600, 20480, map[string]int{"92": 23040, "93": 23040, "94": 23040}, "", "3", "KILL 93"},
		{"the browser process is the pick", 10240, 51200, map[string]int{"92": 12800, "93": 12800, "94": 12800}, "", "3", "KILL 93"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", browserFrame(t, root, c.proxy, c.browser, c.tabs, scores))
			step := "inc=900000 avg=70"
			if c.grow != "" {
				step += `; echo "900000 $((` + c.grow + `)) 10 1 0 0 0" > $R/proc/80/statm`
			}
			nap(t, root, step) // the stall never ends: the guard keeps acting
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=" + c.ticks}, memTicks...)...)
			killed := readFile(t, root, "run/pt/killed")
			if !strings.HasPrefix(killed, c.first) {
				t.Errorf("killed %q, want %s first", killed, c.first)
			}
			for _, k := range strings.Split(killed, "\n") {
				if k != "KILL 92" && k != "KILL 93" && k != "KILL 94" {
					t.Errorf("killed %q: only tabs may go (all: %q)", k, killed)
				}
			}
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "" {
				t.Errorf("pt-hog holds %q: the frame was slowed", got)
			}
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.freeze"); got == "1" {
				t.Errorf("pt-hog is frozen")
			}
			if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, "slowed") || strings.Contains(ev, "paused") || strings.Contains(ev, "node") {
				t.Errorf("events slow, pause or name the proxy:\n%s", ev)
			}
		})
	}
}

// The frame runs as the browser's user: a root process named like Chromium (a
// root chromedriver, a crash handler reparented to init) is never protected.
// As the pick, holding 200 MiB beside small tabs, it is slowed as any hog; the
// browser user's browser process in the same place costs a tab instead.
func TestPtGuardProtectsOnlyTheBrowsersOwnChromium(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name, uid, hog, killed string
	}{
		{"a root chromium", "0", "90", ""},
		{"the browser user's chromium", "1000", "", "KILL 93"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			work := browserFrame(t, root, 10240, 51200, map[string]int{"92": 12800, "93": 12800, "94": 12800},
				map[string]string{"92": "1010", "93": "1012", "94": "1011"})
			writeFile(t, root, "proc/90/status", "Name:\tchromium\nUid:\t"+c.uid+"\t"+c.uid+"\t"+c.uid+"\t"+c.uid+"\n")
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work)
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=1"}, memTicks...)...)
			if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != c.hog {
				t.Errorf("pt-hog holds %q, want %q", got, c.hog)
			}
			if got := readFile(t, root, "run/pt/killed"); got != c.killed {
				t.Errorf("killed %q, want %q", got, c.killed)
			}
		})
	}
}

// The backstop: a protected process that alone holds more than half of the
// guest's RAM is a leak, not the frame. A proxy holding 60% of a 2 GiB browser
// with no tab to take is an ordinary pick: slowed, paused, then killed (the
// supervisor starts it again), not left to stall the box until the kernel's
// OOM kill. One holding 30% with no tab is left alone.
func TestPtGuardBackstopsALeakingProxy(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	const ramK = 2097152 // 2 GiB
	for _, c := range []struct {
		name   string
		share  int // per cent of RAM the proxy holds
		killed string
		events []string
	}{
		{"a proxy holding 60%", 60, "KILL 80", []string{"slowed node (pid 80)", "paused node (pid 80)", "stopped node (pid 80, 1.2 GB)"}},
		{"a proxy holding 30%", 30, "", nil},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			writeFile(t, root, "proc/meminfo", fmt.Sprintf("MemTotal:       %d kB\n", ramK))
			work := browserFrame(t, root, ramK/4*c.share/100, 25600, map[string]int{}, nil)
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work)
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
			if got := readFile(t, root, "run/pt/killed"); got != c.killed {
				t.Errorf("killed %q, want %q", got, c.killed)
			}
			ev := readFile(t, root, "run/pt/events")
			for _, w := range c.events {
				if !strings.Contains(ev, w) {
					t.Errorf("events lack %q:\n%s", w, ev)
				}
			}
			if c.events == nil && ev != "" {
				t.Errorf("a proxy under half of RAM was acted on:\n%s", ev)
			}
		})
	}
}

// Only the frame is protected: a user's own process in a browser guest (run as
// root through the exec API) is the hog and is slowed as ever, and outside a
// browser guest the same proxy-shaped node holding 100 MiB is slowed as before.
func TestPtGuardProtectsOnlyTheFrameOfABrowser(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	t.Run("a user's process in a browser guest", func(t *testing.T) {
		root := memRoot(t)
		work := browserFrame(t, root, 10240, 12800, map[string]int{"92": 12800}, map[string]string{"92": "1010"})
		proc(t, root, "77", "python3", "50", 307200, "0", "700")
		writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work+"77\n")
		runGuard(t, root, append([]string{"PT_GUARD_TICKS=1"}, memTicks...)...)
		if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "77" {
			t.Errorf("pt-hog holds %q, want the user's python3 (77)", got)
		}
	})
	t.Run("not a browser guest", func(t *testing.T) {
		root := memRoot(t)
		work := browserFrame(t, root, 25600, 20480, map[string]int{"92": 23040}, map[string]string{"92": "1010"})
		writeFile(t, root, "run/pt/guard.kind", "\n")
		writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", work)
		runGuard(t, root, append([]string{"PT_GUARD_TICKS=1"}, memTicks...)...)
		if got := readFile(t, root, "sys/fs/cgroup/pt-hog/cgroup.procs"); got != "80" {
			t.Errorf("pt-hog holds %q, want the node (80), as before", got)
		}
	})
}

// A headful browser in the shape its supervisor runs it: beside Chromium, the
// display server it draws on (Xvfb, the biggest process here and unmarked)
// and the window manager. The display is never the pick: slowing it stalls
// every tab and killing it takes the browser down. The browser's heaviest tab
// is killed instead, and nothing is slowed.
func TestPtGuardNeverPicksTheDisplayOfAHeadfulBrowser(t *testing.T) {
	// Xvfb, and TigerVNC's Xvnc, which replaced it so the display also streams to live links.
	for _, display := range []string{"Xvfb", "Xtigervnc"} {
		t.Run(display, func(t *testing.T) { ptGuardSparesDisplay(t, display) })
	}
}

func ptGuardSparesDisplay(t *testing.T, display string) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := memRoot(t)
	proc(t, root, "70", "sh", "1", 256, "0", "666")
	proc(t, root, "75", display, "70", 307200, "0", "700")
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
	if ev := readFile(t, root, "run/pt/events"); strings.Contains(ev, display) || strings.Contains(ev, "openbox") {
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

// groupPressure writes the memory "full" avg10 the kernel keeps for each of the
// guard's own groups.
func groupPressure(t *testing.T, root string, work, hog, control int) {
	t.Helper()
	for g, v := range map[string]int{"pt-work": work, "pt-hog": hog, "pt-control": control} {
		writeFile(t, root, "sys/fs/cgroup/"+g+"/memory.pressure", fmt.Sprintf("some avg10=99.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=%d.40 avg60=0.00 avg300=0.00 total=1\n", v))
	}
}

// The guard acts when the box stalls and its own groups do too. A container at
// a memory limit of its own stalls the box's figure alone, and the idle program
// that would be the pick has no part in it (2026-12-29).
func TestPtGuardActsOnlyWhenItsOwnGroupsStall(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct {
		name                    string
		box, work, hog, control int
		acts                    bool
	}{
		{"the work stalls", 48, 47, 0, 0, true},
		{"the work and the control path together", 48, 12, 0, 11, true},
		{"the hog at its ceiling", 48, 0, 90, 0, true},
		{"a container beside them", 48, 0, 0, 0, false},
		{"the work, and the rest of the box runs", 3, 47, 0, 0, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			writeFile(t, root, "proc/pressure/memory", fmt.Sprintf("full avg10=%d.20 avg60=30.00 avg300=8.00 total=1\n", c.box))
			groupPressure(t, root, c.work, c.hog, c.control)
			runGuard(t, root, append([]string{"PT_GUARD_TICKS=3"}, memTicks...)...)
			killed, ev := readFile(t, root, "run/pt/killed"), readFile(t, root, "run/pt/events")
			if c.acts && killed != "KILL 77" {
				t.Errorf("killed %q, want node (77):\n%s", killed, ev)
			}
			if !c.acts && (killed != "" || ev != "") {
				t.Errorf("killed %q, want nothing done:\n%s", killed, ev)
			}
		})
	}
}

// So does the window after a tab was killed: the next tab goes when the work
// stalls on, never for a container that goes on stalling the box.
func TestPtGuardKillsNoSecondTabForAnotherGroupsStall(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	for _, c := range []struct{ name, ticks, after, want string }{
		{"the work is calm", "14", "own=0", "KILL 92"},
		{"the work stalls on", "7", "own=70 work=$((work + 900000))", "KILL 92\nKILL 91"},
		{"the work stalls on, and the rest of the box runs", "14", "own=70 work=$((work + 900000)) inc=100000 avg=10", "KILL 92"},
	} {
		t.Run(c.name, func(t *testing.T) {
			root := memRoot(t)
			proc(t, root, "77", "node", "1", 12800, "0", "670")
			proc(t, root, "90", "chromium", "77", 25600, "0", "680")
			proc(t, root, "91", "chromium", "90", 262144, "300", "1140")
			proc(t, root, "92", "chromium", "90", 307200, "300", "1150")
			writeFile(t, root, "sys/fs/cgroup/pt-work/cgroup.procs", "60\n77\n90\n91\n92\n")
			groupPressure(t, root, 70, 0, 0)
			writeFile(t, root, "run/pt/work", "1")
			nap(t, root, `inc=900000 own=70
read -r work < $R/run/pt/work
if [ -e $R/run/pt/killed ]; then `+c.after+`; else work=$((work + 900000)); fi
echo $work > $R/run/pt/work
echo "full avg10=$own.00 avg60=0.00 avg300=0.00 total=$work" > $R/sys/fs/cgroup/pt-work/memory.pressure`)
			runGuard(t, root, "PT_GUARD_TICKS="+c.ticks, "PT_GUARD_MEM_ON_SECS=3", "PT_GUARD_MEM_FREEZE_SECS=1", "PT_GUARD_MEM_KILL_SECS=1")
			if got := readFile(t, root, "run/pt/killed"); got != c.want {
				t.Errorf("killed %q, want %q", got, c.want)
			}
		})
	}
}

// A container short of memory reads its evicted pages back, which keeps the
// disk busy: the work's writes are not slowed for that.
func TestPtGuardDoesNotSlowWritesForAnotherGroupsMemory(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := diskRoot(t, map[string]string{"77": "node"})
	writeFile(t, root, "proc/pressure/memory", "full avg10=48.20 avg60=30.00 avg300=8.00 total=1\n")
	groupPressure(t, root, 0, 0, 0)
	fakeDiskGuest(t, root, diskSim{busyMs: 950, writers: map[string]int64{"77": 50_000_000}})
	runGuard(t, root, "PT_GUARD_TICKS=3", "PT_GUARD_ON_SECS=1")
	if got := readFile(t, root, "sys/fs/cgroup/pt-work/io.max"); got != "" {
		t.Errorf("writes were slowed: %q", got)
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

// The zram size is computed in the guest's /bin/sh, which is dash on Debian and
// Ubuntu images, with no awk: an older mawk printed MemTotal*1024 of an 8 GiB
// guest as 8.32865e+09 and dash refused it, so the baseline exited 2 and those
// guests got no swap and no pt-guard.
func TestGuestZramSizesInTheShellNotAwk(t *testing.T) {
	if strings.Contains(guestZram, "awk") {
		t.Fatal("guestZram must not compute MemTotal in awk (mawk prints large products in e-notation)")
	}
	var line string
	for _, l := range strings.Split(guestZram, "\n") {
		if strings.Contains(l, "mt=") && strings.Contains(l, "/proc/meminfo") {
			line = strings.TrimSpace(l)
		}
	}
	if line == "" {
		t.Fatal("guestZram no longer reads MemTotal from /proc/meminfo")
	}
	sh, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("no sh")
	}
	mi := filepath.Join(t.TempDir(), "meminfo")
	if err := os.WriteFile(mi, []byte("MemTotal:        8133444 kB\nMemFree:         7942000 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err := exec.Command(sh, "-c", strings.ReplaceAll(line, "/proc/meminfo", mi)+"\necho $((mt / 4))").CombinedOutput()
	if err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	if got, want := strings.TrimSpace(string(out)), "2082161664"; got != want {
		t.Fatalf("zram disksize for an 8 GiB guest = %q, want %s", got, want)
	}
}
