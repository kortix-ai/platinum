package main

// A volume daemon that died and cannot finish exiting.
//
// A daemon serves ublk devices, and some of its own threads can be inside
// filesystem syscalls on a filesystem that sits on one of them: a node
// replica's host-mounted ext4 (its syncfs and FIFREEZE, vold replica.go).
// Killed or crashed then, its leader exits but those threads wait for I/O
// only a daemon can answer: the process stays a zombie, kill(pid, 0)
// succeeds, cmd.Wait never returns, and its fd table keeps the daemon lock,
// so every new daemon exits refused (volFlock). The host's volume service is
// down until that I/O is failed by hand.
//
// A zombie leader alone means nothing: an ordinary SIGKILL or OOM kill
// leaves the leader in Z while the other threads finish, which can take
// minutes under load (ublk.Recover's note). So the agent acts only when the
// daemon truly cannot exit, and only on what keeps it:
//   - identity: the pid the daemon lock names, with the start time the lock
//     records, is the process now (no reused pid), and the lock's flock is
//     actually held (the flock alone is the exclusion);
//   - stuck: its leader has been a zombie for volZombieStuckAfter (longer
//     than the daemon's own deviceRecoverWait, so an ordinary recovery
//     always gets its full chance first), and on every look in between at
//     least one of its threads was in uninterruptible sleep (D);
//   - target: only the devices that zombie still serves, whose block node
//     is mounted on the host (a node replica: the only kind the daemon's own
//     threads make syscalls on), and that have requests in flight
//     (/sys/block/ublkbN/inflight). A guest's own volume device is never
//     touched: once the zombie is gone the new daemon recovers it by user
//     recovery, and its guest's I/O only waited.
// Such a device gets STOP_DEV alone (vold.StopStuckDevice: bounded, never
// sent twice while one is in the kernel; a stop that timed out is tried again
// one bound later). One device per look, never a list: the first stop may
// free the zombie, and what was proved of it then no longer holds. So right
// before each stop the daemon's identity, its lock, its stuck state and that
// one device (its server, mount and in-flight I/O) are all read again, and
// the stop itself reads the device's server once more inside its
// single-flight slot. The next device waits for the next look, which starts
// from nothing. The kernel fails the device's held I/O, the stuck threads
// return, the zombie goes; the next daemon replaces the dead device with a
// fresh one and keeps the mount and its overlays. Lost: that replica's
// page-cache data not yet written to the device, and the writes in flight
// (its host filesystem aborts and is mounted again). Alerted, naming the
// device and mountpoint. A zombie stuck with no such device is alerted too
// (another cause), once.
//
// It all runs off the agent's main path, one look at a time.

import (
	"bytes"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// volZombieStuckAfter: how long a daemon's leader may stay a zombie with a
// thread in D before the agent takes it for one that cannot exit: past the
// daemon's own deviceRecoverWait (5 min), so any recovery the ordinary path
// can make has had its chance.
var volZombieStuckAfter = volZombieBound()

// volZombieBound is the bound: 6 minutes (the daemon's deviceRecoverWait is
// 5). PT_VOL_ZOMBIE_STUCK_AFTER_TEST shortens it, for a rig's test only.
func volZombieBound() time.Duration {
	if d, err := time.ParseDuration(os.Getenv("PT_VOL_ZOMBIE_STUCK_AFTER_TEST")); err == nil && d > 0 {
		return d
	}
	return 6 * time.Minute
}

// daemonStat is what /proc/<pid>/stat says that matters here.
type daemonStat struct {
	comm      string
	state     byte
	startTime uint64
}

// parseProcStat reads /proc/<pid>/stat: "pid (comm) state ... starttime(22) ...".
func parseDaemonStat(b []byte) (daemonStat, bool) {
	l, r := bytes.IndexByte(b, '('), bytes.LastIndexByte(b, ')')
	if l < 0 || r < l || r+2 >= len(b) {
		return daemonStat{}, false
	}
	f := strings.Fields(string(b[r+2:]))
	// f[0] is field 3 (state); starttime is field 22, f[19].
	if len(f) < 20 || len(f[0]) != 1 {
		return daemonStat{}, false
	}
	st, err := strconv.ParseUint(f[19], 10, 64)
	if err != nil {
		return daemonStat{}, false
	}
	return daemonStat{comm: string(b[l+1 : r]), state: f[0][0], startTime: st}, true
}

var readProcFile = os.ReadFile

func readDaemonStat(path string) (daemonStat, bool) {
	b, err := readProcFile(path)
	if err != nil {
		return daemonStat{}, false
	}
	return parseDaemonStat(b)
}

// volZombie: the process's leader exited and the process is not gone.
func volZombie(pid int) bool {
	s, ok := readDaemonStat(fmt.Sprintf("/proc/%d/stat", pid))
	return ok && s.state == 'Z'
}

// volThreadsInD: some thread of pid is in uninterruptible sleep.
func volThreadsInD(pid int) bool {
	tasks, _ := filepath.Glob(fmt.Sprintf("/proc/%d/task/*/stat", pid))
	for _, t := range tasks {
		if s, ok := readDaemonStat(t); ok && s.state == 'D' {
			return true
		}
	}
	return false
}

// volStartTime is this process's start time as /proc reports it (the lock
// records it beside the pid: a reused pid is not the daemon).
func volStartTime(pid int) uint64 {
	s, _ := readDaemonStat(fmt.Sprintf("/proc/%d/stat", pid))
	return s.startTime
}

// volLockHolder is the pid and start time the daemon lock names (0: none).
func volLockHolder() (pid int, start uint64) {
	b, err := os.ReadFile(volLockPath())
	if err != nil {
		return 0, 0
	}
	f := strings.Fields(string(b))
	if len(f) == 0 {
		return 0, 0
	}
	pid, _ = strconv.Atoi(f[0])
	if len(f) > 1 {
		start, _ = strconv.ParseUint(f[1], 10, 64)
	}
	return pid, start
}

// volLockHeld: some process holds the daemon lock's flock now.
var volLockHeld = func() bool {
	f, err := os.OpenFile(volLockPath(), os.O_RDWR, 0)
	if err != nil {
		return false
	}
	defer f.Close()
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		return errors.Is(err, syscall.EWOULDBLOCK)
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
	return false
}

// ublkDev is a device as GET_DEV_INFO answers it; mountpoint: where its
// block node is mounted on the host ("": not mounted here).
type ublkDev struct {
	id, srvPid int
	mountpoint string
	inflight   bool // /sys/block/ublkbN/inflight is not "0 0"
}

// zombieTarget: d is a host-mounted device with I/O in flight whose server
// is pid.
func zombieTarget(d ublkDev, pid int) bool {
	return pid > 0 && d.srvPid == pid && d.mountpoint != "" && d.inflight
}

// zombieDevices: the host-mounted devices whose server is pid.
func zombieDevices(devs []ublkDev, pid int) []ublkDev {
	var out []ublkDev
	for _, d := range devs {
		if zombieTarget(d, pid) {
			out = append(out, d)
		}
	}
	return out
}

// hostMounts: each mounted device number ("maj:min") and its mountpoint.
func hostMounts() map[string]string {
	out := map[string]string{}
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(b), "\n") {
		if f := strings.Fields(line); len(f) > 4 {
			out[f[2]] = f[4]
		}
	}
	return out
}

var (
	volUblkDevices = func() []ublkDev {
		paths, _ := filepath.Glob("/dev/ublkc*")
		mounts := hostMounts()
		var out []ublkDev
		for _, p := range paths {
			id, err := strconv.Atoi(strings.TrimPrefix(filepath.Base(p), "ublkc"))
			if err != nil {
				continue
			}
			if d, ok := readUblkDev(id, mounts); ok {
				out = append(out, d)
			}
		}
		return out
	}
	// volUblkDevice reads one device afresh (its server, mount, in flight).
	volUblkDevice = func(id int) (ublkDev, bool) { return readUblkDev(id, hostMounts()) }
	volUblkStop   = vold.StopStuckDevice
	volIsZombie   = volZombie
	volInD        = volThreadsInD
	volStartOf    = volStartTime
	volZombieNow  = time.Now
	volAlert      = func(err error, tags map[string]string) { captureErr(err, "vol_zombie_daemon", tags) }
)

// readUblkDev is device id as GET_DEV_INFO, the host's mounts and sysfs say.
func readUblkDev(id int, mounts map[string]string) (ublkDev, bool) {
	info, err := ublk.GetInfoWithin(id, 5*time.Second)
	if err != nil {
		return ublkDev{}, false
	}
	d := ublkDev{id: id, srvPid: int(info.SrvPid)}
	var st syscall.Stat_t
	if syscall.Stat(fmt.Sprintf("/dev/ublkb%d", id), &st) == nil {
		d.mountpoint = mounts[fmt.Sprintf("%d:%d", unix.Major(uint64(st.Rdev)), unix.Minor(uint64(st.Rdev)))]
	}
	if b, err := os.ReadFile(fmt.Sprintf("/sys/block/ublkb%d/inflight", id)); err == nil {
		f := strings.Fields(string(b))
		d.inflight = len(f) == 2 && (f[0] != "0" || f[1] != "0")
	}
	return d, true
}

// volZombieStillStuck reads it all again: the lock still names pid with
// start, its flock is held, pid is that process, still a zombie with a
// thread in D.
func volZombieStillStuck(pid int, start uint64) bool {
	p, s := volLockHolder()
	return p == pid && s == start && start != 0 && volIsZombie(pid) && volInD(pid) && volLockHeld() && volStartOf(pid) == start
}

// volZombieState is the stuck watch's memory of one zombie.
type volZombieState struct {
	start   uint64 // PID reuse must start a fresh observation window.
	pid     int
	since   time.Time
	alerted bool
	stopped map[int]time.Time // when each device's stop was last sent
}

var (
	volZombieMu   sync.Mutex
	volZombieSeen *volZombieState
	volZombieBusy atomic.Bool
)

// volZombieLook is one look of the stuck watch (volZombieKick runs it off
// the main path). It reports whether it stopped a device.
func volZombieLook() bool {
	pid, start := volLockHolder()
	volZombieMu.Lock()
	defer volZombieMu.Unlock()
	if pid <= 0 || !volIsZombie(pid) || !volInD(pid) || !volLockHeld() {
		volZombieSeen = nil // gone, exiting normally, or not holding the lock
		return false
	}
	// The lock's start time, when it records one, must be this process's;
	// one without it (an older daemon's lock) is not acted on.
	if start == 0 || volStartOf(pid) != start {
		if volZombieSeen == nil || volZombieSeen.pid != pid || volZombieSeen.start != 0 {
			volZombieSeen = &volZombieState{pid: pid, since: volZombieNow(), stopped: map[int]time.Time{}}
		}
		if !volZombieSeen.alerted && volZombieNow().Sub(volZombieSeen.since) >= volZombieStuckAfter {
			volZombieSeen.alerted = true
			volAlert(fmt.Errorf("volume daemon pid %d is a zombie holding the daemon lock, but the lock does not prove it is the daemon (start time %d); not acting", pid, start), map[string]string{"pid": strconv.Itoa(pid)})
		}
		return false
	}
	if volZombieSeen == nil || volZombieSeen.pid != pid || volZombieSeen.start != start {
		volZombieSeen = &volZombieState{pid: pid, start: start, since: volZombieNow(), stopped: map[int]time.Time{}}
		log.Printf("[host-agent] volumes: daemon pid=%d is a zombie with threads in uninterruptible sleep; waiting %s for it to exit", pid, volZombieStuckAfter)
		return false
	}
	if volZombieNow().Sub(volZombieSeen.since) < volZombieStuckAfter {
		return false
	}
	devs := zombieDevices(volUblkDevices(), pid)
	if len(devs) == 0 {
		if !volZombieSeen.alerted {
			volZombieSeen.alerted = true
			volAlert(fmt.Errorf("volume daemon pid %d has been a zombie with threads in uninterruptible sleep for over %s, holding the daemon lock, and serves no host-mounted device: no new daemon can start", pid, volZombieStuckAfter),
				map[string]string{"pid": strconv.Itoa(pid)})
		}
		return false
	}
	// A forced stop can lose dirty pages. Report only unless the host explicitly opts in.
	if os.Getenv("PT_VOL_ZOMBIE_STOP") != "1" {
		if !volZombieSeen.alerted {
			volZombieSeen.alerted = true
			volAlert(fmt.Errorf("volume daemon pid %d has been stuck for %s with host-mounted I/O pending; automatic stop is disabled", pid, volZombieStuckAfter), map[string]string{"pid": strconv.Itoa(pid)})
		}
		return false
	}
	// One device per look: the first not stopped within the bound (a stop
	// that timed out, or did not free the zombie, is sent again one bound
	// later, never sooner).
	var d ublkDev
	found := false
	for _, c := range devs {
		if at, ok := volZombieSeen.stopped[c.id]; ok && volZombieNow().Sub(at) < volZombieStuckAfter {
			continue
		}
		d, found = c, true
		break
	}
	if !found {
		return false
	}
	// Proved again right before the stop: the zombie, its lock and this one
	// device. A daemon that let go, or a device it no longer serves, is left.
	if !volZombieStillStuck(pid, start) {
		return false
	}
	cur, ok := volUblkDevice(d.id)
	if !ok || !zombieTarget(cur, pid) {
		return false
	}
	volZombieSeen.stopped[d.id] = volZombieNow()
	err := volUblkStop(d.id, pid)
	if errors.Is(err, vold.ErrStuckOwnerGone) {
		return false // let go between the read and the stop: nothing sent
	}
	what := "stopped it"
	if err != nil {
		what = fmt.Sprintf("its stop did not finish (%v; tried again in %s)", err, volZombieStuckAfter)
	}
	volAlert(fmt.Errorf("volume daemon pid %d could not exit for %s (a zombie with threads stuck on I/O to its own host-mounted ublk device %d, mounted at %s): %s. The next daemon replaces the device and keeps the replica's committed data and overlays; lost: its page-cache data not yet written to the device and the writes in flight (its host filesystem aborts and is mounted again)",
		pid, volZombieStuckAfter, cur.id, cur.mountpoint, what), map[string]string{"pid": strconv.Itoa(pid), "device": strconv.Itoa(cur.id), "mountpoint": cur.mountpoint})
	return true
}

// volZombieKick runs a look in the background unless one is running.
func volZombieKick() {
	if !volZombieBusy.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer volZombieBusy.Store(false)
		volZombieLook()
	}()
}
