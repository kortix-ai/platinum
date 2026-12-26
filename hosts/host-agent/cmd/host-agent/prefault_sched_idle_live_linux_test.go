//go:build linux

package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// TestPrefaultSchedIdleLive runs the watch over real Cloud Hypervisor restores,
// as root on a KVM machine with no host agent running:
//
//	sudo PT_PREFAULT_IDLE_LIVE=1 PT_PREFAULT_IDLE_LIVE_CH=<cloud-hypervisor> \
//	  PT_PREFAULT_IDLE_LIVE_SNAP=<snapshot dir> [PT_PREFAULT_IDLE_LIVE_HOT=<memory-hot>] \
//	  [PT_PREFAULT_IDLE_LIVE_REPS=5] [PT_PREFAULT_IDLE_LIVE_THREADS=2] \
//	  [PT_PREFAULT_IDLE_LIVE_CPU_MAX="400000 100000"] ./host-agent.test -test.run TestPrefaultSchedIdleLive -test.v
//
// SNAP is a CH snapshot (config.json, state.json, memory-ranges). Each rep
// restores it on demand once per arm, interleaved:
//   - off: the flag off: no watch, and no thread of CH ever reads SCHED_IDLE;
//   - on: startPrefaultSchedIdle right after CH starts, as restoreClone calls
//     it: every uffd-prefault* thread reads SCHED_IDLE once switched, no other
//     CH thread ever does, the watch ends prefault-ended, and CH logs exactly
//     one "prefault done";
//   - gate: as on, and once a prefault thread reads SCHED_IDLE the stop's
//     snapshot gate (waitForUFFDPrefault) runs: it must confirm the prefault,
//     the watch ends "stopped", and no prefault thread reads SCHED_IDLE after it.
//
// It logs CH's own time to "prefault done" per arm. With CPU_MAX each restore
// runs in its own cgroup with that cpu.max, as a VM does in its scope.
func TestPrefaultSchedIdleLive(t *testing.T) {
	if os.Getenv("PT_PREFAULT_IDLE_LIVE") != "1" {
		t.Skip("set PT_PREFAULT_IDLE_LIVE=1 (root, KVM, no host agent on the machine)")
	}
	if os.Geteuid() != 0 {
		t.Fatal("needs root: CH on KVM, and the threads of another process")
	}
	ch, snap := os.Getenv("PT_PREFAULT_IDLE_LIVE_CH"), os.Getenv("PT_PREFAULT_IDLE_LIVE_SNAP")
	if ch == "" || snap == "" {
		t.Fatal("PT_PREFAULT_IDLE_LIVE_CH and PT_PREFAULT_IDLE_LIVE_SNAP are required")
	}
	reps, _ := strconv.Atoi(os.Getenv("PT_PREFAULT_IDLE_LIVE_REPS"))
	reps = max(reps, 1)
	threads, _ := strconv.Atoi(os.Getenv("PT_PREFAULT_IDLE_LIVE_THREADS"))
	done := map[string][]float64{}
	for i := 0; i < reps; i++ {
		for _, arm := range []string{"off", "on", "gate"} {
			ms := prefaultIdleLiveRestore(t, arm, i, ch, snap, os.Getenv("PT_PREFAULT_IDLE_LIVE_HOT"), threads, os.Getenv("PT_PREFAULT_IDLE_LIVE_CPU_MAX"))
			done[arm] = append(done[arm], ms)
		}
	}
	for _, arm := range []string{"off", "on", "gate"} {
		d := slices.Clone(done[arm])
		slices.Sort(d)
		t.Logf("arm %-4s n=%d prefault done p50 %.1f ms (min %.1f max %.1f): %v", arm, len(d), d[len(d)/2], d[0], d[len(d)-1], done[arm])
	}
}

var prefaultDoneIn = regexp.MustCompile(`prefault done in ([\d.]+)(ns|µs|us|ms|s)\b`)

// prefaultIdleLiveRestore restores snap once in arm and returns CH's "prefault done in" (ms).
func prefaultIdleLiveRestore(t *testing.T, arm string, i int, ch, snap, hot string, threads int, cpuMax string) float64 {
	t.Helper()
	r := filepath.Join(t.TempDir(), fmt.Sprintf("sbx_live_%s_%d", arm, i))
	if err := os.MkdirAll(r, 0o755); err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	b, err := os.ReadFile(filepath.Join(snap, "config.json"))
	if err == nil {
		err = json.Unmarshal(b, &cfg)
	}
	if err != nil {
		t.Fatal(err)
	}
	if s, ok := cfg["serial"].(map[string]any); ok {
		s["file"] = filepath.Join(r, "serial.log")
	}
	b, _ = json.Marshal(cfg)
	if err := os.WriteFile(filepath.Join(r, "config.json"), b, 0o644); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"state.json", "memory-ranges"} {
		if err := os.Symlink(filepath.Join(snap, f), filepath.Join(r, f)); err != nil {
			t.Fatal(err)
		}
	}
	if hot != "" {
		if err := os.Symlink(hot, filepath.Join(r, "memory-hot")); err != nil {
			t.Fatal(err)
		}
	}
	if threads > 1 {
		if err := os.WriteFile(filepath.Join(r, uffdPrefaultThreadsFile), []byte(strconv.Itoa(threads)+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.Command(ch, "-v", "--api-socket", "path="+filepath.Join(r, "api.sock"),
		"--restore", "source_url=file://"+r+",memory_restore_mode=ondemand,resume=true",
		"--seccomp", "true", "--log-file", filepath.Join(r, "ch.log"))
	if cpuMax != "" {
		cg := fmt.Sprintf("/sys/fs/cgroup/pt-prefault-idle-live-%d-%s-%d", os.Getpid(), arm, i)
		if err := os.Mkdir(cg, 0o755); err != nil {
			t.Fatal(err)
		}
		defer os.Remove(cg)
		if err := os.WriteFile(filepath.Join(cg, "cpu.max"), []byte(cpuMax), 0o644); err != nil {
			t.Fatal(err)
		}
		fd, err := syscall.Open(cg, syscall.O_RDONLY|syscall.O_DIRECTORY, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer syscall.Close(fd)
		cmd.SysProcAttr = &syscall.SysProcAttr{UseCgroupFD: true, CgroupFD: fd}
	}
	if arm == "off" {
		t.Setenv(envPrefaultSchedIdle, "")
	} else {
		t.Setenv(envPrefaultSchedIdle, "1")
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	// The agent's order: the watch right after CH starts (restoreClone).
	w := startPrefaultSchedIdle(filepath.Base(r), r, cmd.Process.Pid, false)
	if (w != nil) != (arm != "off") {
		t.Fatalf("%s: watch %v", arm, w != nil)
	}

	// Sample every thread's policy every millisecond until stop.
	type sample struct {
		at     time.Time
		comm   string
		policy int
	}
	var (
		mu      sync.Mutex
		samples []sample
		stop    = make(chan struct{})
		sampled = make(chan struct{})
	)
	taskDir := filepath.Join("/proc", strconv.Itoa(cmd.Process.Pid), "task")
	go func() {
		defer close(sampled)
		for {
			select {
			case <-stop:
				return
			default:
			}
			tids, _ := readTids(taskDir)
			for _, tid := range tids {
				comm, err := readThreadComm(taskDir, tid)
				if err != nil {
					continue
				}
				if p, err := prefaultSched.policy(tid); err == nil {
					mu.Lock()
					samples = append(samples, sample{time.Now(), comm, p})
					mu.Unlock()
				}
			}
			time.Sleep(time.Millisecond)
		}
	}()
	idleSeen := func() bool {
		mu.Lock()
		defer mu.Unlock()
		for _, s := range samples {
			if isPrefaultThread(s.comm) && s.policy == schedIdle {
				return true
			}
		}
		return false
	}

	var gateDone time.Time
	deadline := time.Now().Add(120 * time.Second)
	for !chLogHasPrefaultDone(r) {
		if time.Now().After(deadline) {
			t.Fatalf("%s %d: no prefault done in 120s", arm, i)
		}
		if arm == "gate" && gateDone.IsZero() && idleSeen() {
			if !waitForUFFDPrefault(r, 60*time.Second) {
				t.Fatalf("gate %d: the snapshot gate did not confirm the prefault", i)
			}
			gateDone = time.Now()
		}
		time.Sleep(time.Millisecond)
	}
	if w != nil {
		select {
		case <-w.done:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s %d: the watch did not end within 5s of prefault done", arm, i)
		}
	}
	close(stop)
	<-sampled

	log, _ := os.ReadFile(filepath.Join(r, "ch.log"))
	if n := strings.Count(string(log), "UFFD handler: prefault done"); n != 1 {
		t.Fatalf("%s %d: %d 'prefault done' lines", arm, i, n)
	}
	m := prefaultDoneIn.FindStringSubmatch(string(log))
	if m == nil {
		t.Fatalf("%s %d: no 'prefault done in' figure", arm, i)
	}
	v, _ := strconv.ParseFloat(m[1], 64)
	ms := v * map[string]float64{"ns": 1e-6, "µs": 1e-3, "us": 1e-3, "ms": 1, "s": 1000}[m[2]]

	pfIdle, pfSamples, otherIdle := 0, 0, map[string]int{}
	afterGate := 0
	pfComms := map[string]bool{}
	for _, s := range samples {
		if isPrefaultThread(s.comm) {
			pfSamples++
			pfComms[s.comm] = true
			if s.policy == schedIdle {
				pfIdle++
				if !gateDone.IsZero() && s.at.After(gateDone) {
					afterGate++
				}
			}
		} else if s.policy != schedOther {
			otherIdle[s.comm]++
		}
	}
	if len(otherIdle) > 0 {
		t.Fatalf("%s %d: threads that are not prefault threads changed policy: %v", arm, i, otherIdle)
	}
	switch arm {
	case "off":
		if pfIdle > 0 {
			t.Fatalf("off %d: %d prefault samples at SCHED_IDLE with the flag off", i, pfIdle)
		}
	case "on":
		if pfSamples > 0 && pfIdle == 0 {
			t.Fatalf("on %d: %d prefault samples, none at SCHED_IDLE", i, pfSamples)
		}
		if w.end != "prefault-ended" {
			t.Fatalf("on %d: the watch ended %q, want prefault-ended", i, w.end)
		}
	case "gate":
		if gateDone.IsZero() {
			t.Logf("gate %d: the prefault finished before a thread was sampled at SCHED_IDLE; the gate did not run", i)
		} else if w.end != "stopped" || afterGate > 0 {
			t.Fatalf("gate %d: watch end %q, %d SCHED_IDLE samples after the gate returned", i, w.end, afterGate)
		}
	}
	names := make([]string, 0, len(pfComms))
	for c := range pfComms {
		names = append(names, c)
	}
	slices.Sort(names)
	end := "-"
	if w != nil {
		end = fmt.Sprintf("%s switched=%d", w.end, w.switched)
	}
	t.Logf("%-4s %d: prefault done in %.1f ms; prefault threads %v: %d samples, %d at SCHED_IDLE; watch %s; gate ran %v",
		arm, i, ms, names, pfSamples, pfIdle, end, !gateDone.IsZero())
	return ms
}
