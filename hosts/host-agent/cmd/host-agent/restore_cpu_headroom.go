package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// RESTORE CPU HEADROOM (restore_clone's cpuHeadroom; the control plane's
// flags.restore_cpu_headroom, off by default).
//
// A VM runs in its own pt-vms.slice scope with CPUQuota = its vCPUs x 100%
// (vmScopeArgs): cpu.max "200000 100000" for a 2 vCPU browser. That quota
// covers the whole Cloud Hypervisor process, and an ondemand restore runs two
// threads of its own beside the vCPUs until "UFFD handler: prefault done": the
// prefault sweep (uffd-prefault) and the fault handler (uffd-handler). On Prod
// us-node1 (EPYC 7452, 2026-12-14) a 2 vCPU browser restore's prefault took
// 1.28 s; in that window the scope was throttled in 13 of its first 14 CFS
// periods (cpu.stat throttled_usec 1454 ms), the two helpers ran at ~0.6 CPU
// each, and each vCPU ran ~40% of the wall time (schedstat). That window is
// the browser's Chromium start, so the guest's CDP proxy let its first client
// through ~1.03 s after the release (cdp-proxy timing injector=, p50), where
// the same Chromium restarted in the same guest after the window took ~0.30 s.
//
// With cpuHeadroom N, the restore raises the scope's cpu.max by N CPUs before
// the guest resumes, and puts back what was there once this session's ch.log
// says the prefault is done, CH exits, or restoreHeadroomMaxWindow passes,
// whichever is first. The guest sees the same vCPUs; only the cap on the whole
// process is higher while the host's own restore work runs in it. The write
// goes straight to the cgroup file (no PID 1 round trip on the restore's path).
//
// The put-back writes only while the file still holds the boosted value: a
// systemd re-apply in between has ended the boost already. A live resize ends
// it first (endRestoreCPUHeadroom, under the same lock), so its own cap is
// never undone. The record of a boost lives in restoreHeadroomDir, root's and
// outside every jail (a jail is the CH user's); sweepRestoreCPUHeadroom
// settles one this process is not watching (an agent restarted in the window,
// a put-back that failed) at start and every 60 s, whichever path adopted the VM.
// So after an agent restart a boost whose prefault outlives the restart lasts
// until the next sweep finds it over: up to 60-90 s, not 30.

const (
	// restoreHeadroomMaxCPUs bounds what a command may ask for.
	restoreHeadroomMaxCPUs = 4
	// restoreHeadroomMaxWindow is the longest a boost lasts: a 12 GiB image's
	// prefault takes up to ~15 s (template_hot.go), a browser's 0.3-1.3 s.
	restoreHeadroomMaxWindow = 30 * time.Second
	// restoreHeadroomPoll: how often the window's end is looked for (the new
	// bytes of ch.log since the last look).
	restoreHeadroomPoll = 50 * time.Millisecond
	// prefaultDoneLine is CH's own line (patch 0003/0004), as chLogHasPrefaultDone reads it.
	prefaultDoneLine = "UFFD handler: prefault done"
)

// cgroupFSRoot and headroomProcRoot are where the cgroup v2 tree and /proc are
// read; tests point them at a temp dir.
var (
	cgroupFSRoot     = "/sys/fs/cgroup"
	headroomProcRoot = "/proc"
)

// restoreHeadroomDir holds one record per boost in force, named by sandbox:
// root's, 0700, outside every jail.
func restoreHeadroomDir() string { return filepath.Join(dataRoot, "cpu-headroom") }

// headroomDirReady makes restoreHeadroomDir a real directory only root may use.
func headroomDirReady() error {
	d := restoreHeadroomDir()
	if err := os.MkdirAll(d, 0o700); err != nil {
		return err
	}
	st, err := os.Lstat(d)
	if err != nil {
		return err
	}
	if !st.IsDir() {
		return fmt.Errorf("%s is not a directory", d)
	}
	if st.Mode().Perm() != 0o700 {
		return os.Chmod(d, 0o700)
	}
	return nil
}

// clampRestoreHeadroom is the CPUs a command's cpuHeadroom grants: 0..restoreHeadroomMaxCPUs.
func clampRestoreHeadroom(n int) int {
	return min(max(n, 0), restoreHeadroomMaxCPUs)
}

// parseCPUMax reads a cpu.max line: quota and period in microseconds, quota -1
// for "max".
func parseCPUMax(line string) (quota, period int64, err error) {
	f := strings.Fields(line)
	if len(f) != 2 {
		return 0, 0, fmt.Errorf("cpu.max %q: want two fields", line)
	}
	if period, err = strconv.ParseInt(f[1], 10, 64); err != nil || period <= 0 {
		return 0, 0, fmt.Errorf("cpu.max %q: bad period", line)
	}
	if f[0] == "max" {
		return -1, period, nil
	}
	if quota, err = strconv.ParseInt(f[0], 10, 64); err != nil || quota <= 0 {
		return 0, 0, fmt.Errorf("cpu.max %q: bad quota", line)
	}
	return quota, period, nil
}

// boostedCPUMax is orig with cpus more CPUs of quota; "" when there is no cap to raise.
func boostedCPUMax(orig string, cpus int) (string, error) {
	quota, period, err := parseCPUMax(orig)
	if err != nil {
		return "", err
	}
	if quota < 0 || cpus <= 0 {
		return "", nil
	}
	return fmt.Sprintf("%d %d", quota+int64(cpus)*period, period), nil
}

func readCPUMax(dir string) (string, error) {
	b, err := os.ReadFile(filepath.Join(dir, "cpu.max"))
	return strings.TrimSpace(string(b)), err
}

func writeCPUMax(dir, line string) error {
	return os.WriteFile(filepath.Join(dir, "cpu.max"), []byte(line+"\n"), 0o644)
}

// cpuThrottled is the scope's cpu.stat nr_throttled and throttled_usec (0, 0 unread).
func cpuThrottled(dir string) (periods, usec int64) {
	b, err := os.ReadFile(filepath.Join(dir, "cpu.stat"))
	if err != nil {
		return 0, 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(line, " ")
		if !ok {
			continue
		}
		n, _ := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		switch k {
		case "nr_throttled":
			periods = n
		case "throttled_usec":
			usec = n
		}
	}
	return periods, usec
}

// restoreHeadroom is one boost in force.
type restoreHeadroom struct {
	sandboxID, jailDir, dir string
	// scope is the cgroup path below cgroupFSRoot (dir is cgroupFSRoot+scope).
	scope         string
	pid, cpus     int
	orig, boosted string
	since         time.Time
	// throttled periods and usec when the boost went on, for the end line.
	periods0, usec0 int64
	ended           bool // under headroomMu
}

var (
	// headroomMu serialises a boost's end with a live resize's (endRestoreCPUHeadroom).
	headroomMu     sync.Mutex
	headroomActive = map[string]*restoreHeadroom{}
)

// record is the boost's line in restoreHeadroomDir: CH's pid, its scope, the
// original cpu.max, the boosted one.
func (h *restoreHeadroom) record() string {
	return fmt.Sprintf("%d\n%s\n%s\n%s\n", h.pid, h.scope, h.orig, h.boosted)
}

// headroomFromRecord is the boost sandboxID's record describes, when its CH
// still runs in the scope the record names (a pid reused by another VM's CH
// runs in another scope). nil, nil: nothing left to put back (its CH is gone).
func headroomFromRecord(sandboxID string, b []byte) (*restoreHeadroom, error) {
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 4 {
		return nil, errors.New("want pid, scope, original and boosted lines")
	}
	pid, err := strconv.Atoi(strings.TrimSpace(lines[0]))
	if err != nil || pid <= 0 {
		return nil, fmt.Errorf("bad pid %q", lines[0])
	}
	scope, orig, boosted := strings.TrimSpace(lines[1]), strings.TrimSpace(lines[2]), strings.TrimSpace(lines[3])
	q0, p0, e1 := parseCPUMax(orig)
	q1, p1, e2 := parseCPUMax(boosted)
	if e1 != nil || e2 != nil || q0 < 0 || p0 != p1 || q1 <= q0 || q1-q0 > int64(restoreHeadroomMaxCPUs)*p0 || (q1-q0)%p0 != 0 {
		return nil, fmt.Errorf("not a headroom of 1-%d CPUs: %q -> %q", restoreHeadroomMaxCPUs, orig, boosted)
	}
	if syscall.Kill(pid, 0) != nil || vmScopeCgroupPath(headroomProcRoot, pid) != scope || scope == "" {
		return nil, nil
	}
	h := &restoreHeadroom{sandboxID: sandboxID, jailDir: jailDirFor(sandboxID), scope: scope, dir: filepath.Join(cgroupFSRoot, scope),
		pid: pid, cpus: int((q1 - q0) / p0), orig: orig, boosted: boosted}
	h.periods0, h.usec0 = cpuThrottled(h.dir)
	return h, nil
}

// startRestoreCPUHeadroom raises the VM's scope cpu.max by cpus CPUs until its
// restore's prefault is done (see the file comment). Called once CH answers its
// API and before the guest resumes. Never fails the restore: anything that
// stops the boost is logged and the restore goes on at the scope's own cap.
// Returns the boost (nil when none went on); its settle runs in the background.
func startRestoreCPUHeadroom(sandboxID, jailDir string, pid, cpus int) *restoreHeadroom {
	cpus = clampRestoreHeadroom(cpus)
	if cpus == 0 || pid <= 0 {
		return nil
	}
	h, err := applyRestoreCPUHeadroom(sandboxID, jailDir, pid, cpus)
	if err != nil {
		log.Printf("[host-agent] %s restore-cpu-headroom not applied: %v", sandboxID, err)
		return nil
	}
	go h.settle(restoreHeadroomMaxWindow)
	return h
}

func applyRestoreCPUHeadroom(sandboxID, jailDir string, pid, cpus int) (*restoreHeadroom, error) {
	path := vmScopeCgroupPath(headroomProcRoot, pid)
	if path == "" {
		return nil, errors.New("not in a pt-vms.slice scope (launched uncapped)")
	}
	dir := filepath.Join(cgroupFSRoot, path)
	orig, err := readCPUMax(dir)
	if err != nil {
		return nil, err
	}
	boosted, err := boostedCPUMax(orig, cpus)
	if err != nil {
		return nil, err
	}
	if boosted == "" {
		return nil, fmt.Errorf("cpu.max %q has no cap to raise", orig)
	}
	h := &restoreHeadroom{sandboxID: sandboxID, jailDir: jailDir, scope: path, dir: dir, pid: pid, cpus: cpus, orig: orig, boosted: boosted, since: time.Now()}
	headroomMu.Lock()
	defer headroomMu.Unlock()
	if prev := headroomActive[sandboxID]; prev != nil && !prev.ended {
		return nil, errors.New("a boost of this sandbox is still in force")
	}
	// The record first: a boost the agent cannot find again after a restart must not exist.
	if err := headroomDirReady(); err != nil {
		return nil, fmt.Errorf("record dir: %w", err)
	}
	recPath := filepath.Join(restoreHeadroomDir(), sandboxID)
	if err := os.WriteFile(recPath, []byte(h.record()), 0o600); err != nil {
		return nil, fmt.Errorf("record: %w", err)
	}
	h.periods0, h.usec0 = cpuThrottled(dir)
	if err := writeCPUMax(dir, boosted); err != nil {
		_ = os.Remove(recPath)
		return nil, fmt.Errorf("write cpu.max: %w", err)
	}
	headroomActive[sandboxID] = h
	return h, nil
}

// prefaultWatch reads a jail's ch.log from where it last stopped and says once
// it holds this session's "prefault done" (ch.log is new for each launch).
type prefaultWatch struct {
	path string
	off  int64
	tail []byte
}

func (w *prefaultWatch) done() bool {
	f, err := openRegularInJail(filepath.Dir(w.path), filepath.Base(w.path), uint64(os.O_RDONLY), 0)
	if err != nil {
		return false
	}
	defer f.Close()
	if st, err := f.Stat(); err == nil && st.Size() < w.off {
		w.off, w.tail = 0, nil // rotated
	}
	if _, err := f.Seek(w.off, io.SeekStart); err != nil {
		return false
	}
	b, _ := io.ReadAll(io.LimitReader(f, 4<<20))
	w.off += int64(len(b))
	buf := append(w.tail, b...)
	if bytes.Contains(buf, []byte(prefaultDoneLine)) {
		return true
	}
	if keep := len(prefaultDoneLine) - 1; len(buf) > keep {
		buf = buf[len(buf)-keep:]
	}
	w.tail = append([]byte(nil), buf...)
	return false
}

// settle waits for the window's end (this session's prefault done, CH gone, or
// max), then puts the scope's own cap back.
func (h *restoreHeadroom) settle(max time.Duration) {
	why := "max"
	w := &prefaultWatch{path: filepath.Join(h.jailDir, "ch.log")}
	for deadline := h.since.Add(max); time.Now().Before(deadline); time.Sleep(restoreHeadroomPoll) {
		headroomMu.Lock()
		ended := h.ended
		headroomMu.Unlock()
		if ended {
			return // a live resize ended it
		}
		if w.done() {
			why = "prefault-done"
			break
		}
		if syscall.Kill(h.pid, 0) != nil {
			why = "ch-exited"
			break
		}
	}
	h.end(why)
}

// end puts the original cpu.max back if the file still holds the boost, and
// logs the window: how long, why it ended, and the throttling in it. Once.
func (h *restoreHeadroom) end(why string) {
	headroomMu.Lock()
	defer headroomMu.Unlock()
	if h.ended {
		return
	}
	h.ended = true
	if headroomActive[h.sandboxID] == h {
		delete(headroomActive, h.sandboxID)
	}
	periods, usec := cpuThrottled(h.dir)
	restored := "yes"
	if now, err := readCPUMax(h.dir); err != nil {
		restored = "scope-gone"
	} else if now != h.boosted {
		restored = "changed-meanwhile"
	} else if err := writeCPUMax(h.dir, h.orig); err != nil {
		log.Printf("[host-agent] %s restore-cpu-headroom: put back %q failed: %v (the sweep tries again)", h.sandboxID, h.orig, err)
		restored = "failed"
	}
	if restored != "failed" {
		removeHeadroomRecord(h.sandboxID, h.record())
	}
	log.Printf("[perf] %s restore-cpu-headroom +%d cpus window=%dms end=%s restored=%s cap=%q boosted=%q throttled_periods=%d throttled_ms=%d",
		h.sandboxID, h.cpus, time.Since(h.since).Milliseconds(), why, restored, h.orig, h.boosted,
		max(periods-h.periods0, 0), max(usec-h.usec0, 0)/1000)
}

// removeHeadroomRecord removes sandboxID's record only while it is still want:
// a later restore of the same sandbox has a record of its own.
func removeHeadroomRecord(sandboxID, want string) {
	p := filepath.Join(restoreHeadroomDir(), sandboxID)
	if b, err := os.ReadFile(p); err == nil && string(b) == want {
		_ = os.Remove(p)
	}
}

// endRestoreCPUHeadroom ends sandboxID's boost now, its cap put back, before a
// live resize sets the scope's cap of its own (live_resize.go): the one this
// process watches, or one only its record knows (an agent restarted in the
// window, a failed put-back), which the sweep would otherwise end later, over
// the resize's cap. A no-op with none.
func endRestoreCPUHeadroom(sandboxID, why string) {
	headroomMu.Lock()
	h := headroomActive[sandboxID]
	headroomMu.Unlock()
	if h == nil {
		b, err := os.ReadFile(filepath.Join(restoreHeadroomDir(), sandboxID))
		if err != nil {
			return
		}
		if h, err = headroomFromRecord(sandboxID, b); h == nil {
			if err != nil {
				log.Printf("[host-agent] %s restore-cpu-headroom: dropping a record that does not parse: %v", sandboxID, err)
			}
			removeHeadroomRecord(sandboxID, string(b))
			return
		}
		h.since = time.Now()
	}
	h.end(why)
}

// sweepRestoreCPUHeadroom settles the boosts on record that no settle of this
// process watches: a previous agent's (restarted inside the window) or one whose
// put-back failed. One whose window may still be running (its CH alive, its
// prefault not done, younger than restoreHeadroomMaxWindow) is left for a later sweep.
func sweepRestoreCPUHeadroom(now time.Time) {
	ents, err := os.ReadDir(restoreHeadroomDir())
	if err != nil {
		return
	}
	for _, e := range ents {
		sandboxID := e.Name()
		if !e.Type().IsRegular() {
			continue
		}
		headroomMu.Lock()
		watched := headroomActive[sandboxID] != nil
		headroomMu.Unlock()
		if watched {
			continue
		}
		b, err := os.ReadFile(filepath.Join(restoreHeadroomDir(), sandboxID))
		info, ierr := e.Info()
		if err != nil || ierr != nil {
			continue
		}
		h, perr := headroomFromRecord(sandboxID, b)
		if h == nil {
			// Not a headroom, or its CH (and its scope with it) is gone.
			if perr != nil {
				log.Printf("[host-agent] %s restore-cpu-headroom: dropping a record that does not parse: %v", sandboxID, perr)
			}
			removeHeadroomRecord(sandboxID, string(b))
			continue
		}
		if now.Sub(info.ModTime()) < restoreHeadroomMaxWindow && !chLogHasPrefaultDone(h.jailDir) {
			continue
		}
		h.since = info.ModTime()
		h.end("sweep")
	}
}
