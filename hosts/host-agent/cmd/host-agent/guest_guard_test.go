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
