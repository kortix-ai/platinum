package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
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

// The guard on a fake root, one pass: the control path (the agent) goes to
// pt-control, the work to pt-work, PID 1 stays; under sustained full I/O
// pressure pt-work's writes are capped on every virtio disk, never
// pt-control's, and it says so with the top writer.
func TestPtGuardIsolatesAndThrottles(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("no sh")
	}
	root := t.TempDir()
	cg := "sys/fs/cgroup/"
	writeFile(t, root, cg+"cgroup.subtree_control", "")
	writeFile(t, root, cg+"cgroup.procs", "1\n50\n77\n")
	writeFile(t, root, "proc/1/comm", "pt-init\n")
	writeFile(t, root, "proc/50/comm", "invm-agent\n")
	writeFile(t, root, "proc/77/comm", "node\n")
	writeFile(t, root, "proc/77/io", "rchar: 1\nwrite_bytes: 1000\n")
	writeFile(t, root, "proc/uptime", "123.45 1.0\n")
	writeFile(t, root, "proc/pressure/io", "some avg10=95.00 avg60=50.00 avg300=10.00 total=1\nfull avg10=91.50 avg60=40.00 avg300=9.00 total=1\n")
	writeFile(t, root, "sys/block/vda/dev", "253:0\n")
	writeFile(t, root, "sys/block/vdb/dev", "253:16\n")
	writeFile(t, root, "run/pt/.keep", "")
	for _, g := range []string{"pt-control", "pt-work"} {
		writeFile(t, root, cg+g+"/cgroup.procs", "")
	}
	cmd := exec.Command("sh", filepath.Join("pt-guard.sh"))
	cmd.Env = append(os.Environ(), "PT_GUARD_ROOT="+root, "PT_GUARD_ONCE=1", "PT_GUARD_ON_SECS=1", "PT_GUARD_DISK_BPS=200000000")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("guard: %v\n%s", err, out)
	}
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
	if !strings.Contains(ev, "slowed writes of the box's work to 160 MB/s") || !strings.Contains(ev, "Top writer: node (pid 77)") {
		t.Errorf("events %q", ev)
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
			root := t.TempDir()
			cg := "sys/fs/cgroup/"
			writeFile(t, root, cg+"cgroup.subtree_control", "")
			writeFile(t, root, cg+"cgroup.procs", "1\n77\n")
			writeFile(t, root, "proc/1/comm", "pt-init\n")
			writeFile(t, root, "proc/77/comm", "node\n")
			writeFile(t, root, "proc/77/io", "write_bytes: 1000\n")
			writeFile(t, root, "proc/uptime", "123.45 1.0\n")
			writeFile(t, root, "proc/pressure/io", "some avg10=95.00 avg60=0 avg300=0 total=1\nfull avg10=91.50 avg60=0 avg300=0 total=1\n")
			writeFile(t, root, "sys/block/vdb/dev", "253:16\n")
			writeFile(t, root, "run/pt/.keep", "")
			for _, g := range []string{"pt-control", "pt-work"} {
				writeFile(t, root, cg+g+"/cgroup.procs", "")
			}
			cmd := exec.Command("sh", "pt-guard.sh")
			cmd.Env = append(os.Environ(), "PT_GUARD_ROOT="+root, "PT_GUARD_ONCE=1", "PT_GUARD_ON_SECS=1", "PT_GUARD_CEIL_SECS=1",
				"PT_GUARD_THROTTLE_PCT="+c.throttlePct, "PT_GUARD_DISK_BPS=200000000")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("guard: %v\n%s", err, out)
			}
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
