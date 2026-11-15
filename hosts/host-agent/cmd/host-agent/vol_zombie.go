package main

// A volume daemon that died with threads stuck in the kernel.
//
// A daemon serves ublk devices, and some of its own threads can be inside
// filesystem syscalls on a filesystem that sits on one of them (a node
// replica's host mount: its syncfs and FIFREEZE). Killed or crashed then, its
// main thread exits but those threads wait for I/O only a daemon can answer,
// so the process stays a zombie: kill(pid, 0) still succeeds, cmd.Wait never
// returns, and its fd table keeps the daemon lock, so every new daemon exits
// refused (volFlock). The host's volume service is then gone until someone
// fails that I/O by hand.
//
// The agent fails it: a zombie daemon counts as exited, and before a new
// daemon starts, each ublk device the zombie still serves (GET_DEV_INFO's
// server pid) AND that is mounted on the host (a node replica's ext4: the
// only kind the daemon's own threads make syscalls on) is stopped: the
// kernel fails its held requests with EIO, the stuck threads return, the
// zombie goes and releases the lock, and the new daemon recovers every other
// device (sandboxes' own volumes, whose guests only see their I/O wait) by
// user recovery, as after a crash. A guest's own device is never stopped.

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/ublk"
)

// volZombie: the process's main thread exited and the process is not gone.
func volZombie(pid int) bool {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	return err == nil && statIsZombie(b)
}

// statIsZombie reads /proc/<pid>/stat: the state follows the comm's last ')'.
func statIsZombie(stat []byte) bool {
	i := bytes.LastIndexByte(stat, ')')
	return i >= 0 && i+2 < len(stat) && stat[i+2] == 'Z'
}

// volLockHolder is the pid the daemon lock names (volLockDaemon writes it), 0 if none.
func volLockHolder() int {
	b, err := os.ReadFile(volLockPath())
	if err != nil {
		return 0
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(b)))
	return pid
}

// ublkDev is a device as GET_DEV_INFO answers it; mounted: its block node
// is mounted on the host (a node replica).
type ublkDev struct {
	id, srvPid int
	mounted    bool
}

// zombieDevices: the host-mounted devices whose server is pid.
func zombieDevices(devs []ublkDev, pid int) []int {
	var out []int
	for _, d := range devs {
		if pid > 0 && d.srvPid == pid && d.mounted {
			out = append(out, d.id)
		}
	}
	return out
}

// hostMountedDevs: the device numbers ("maj:min") mounted on the host.
func hostMountedDevs() map[string]bool {
	out := map[string]bool{}
	b, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return out
	}
	for _, line := range strings.Split(string(b), "\n") {
		if f := strings.Fields(line); len(f) > 2 {
			out[f[2]] = true
		}
	}
	return out
}

var (
	volUblkDevices = func() []ublkDev {
		paths, _ := filepath.Glob("/dev/ublkc*")
		mounted := hostMountedDevs()
		var out []ublkDev
		for _, p := range paths {
			id, err := strconv.Atoi(strings.TrimPrefix(filepath.Base(p), "ublkc"))
			if err != nil {
				continue
			}
			info, err := ublk.GetInfoWithin(id, 5*time.Second)
			if err != nil {
				continue
			}
			d := ublkDev{id: id, srvPid: int(info.SrvPid)}
			var st syscall.Stat_t
			if syscall.Stat(fmt.Sprintf("/dev/ublkb%d", id), &st) == nil {
				d.mounted = mounted[fmt.Sprintf("%d:%d", unix.Major(uint64(st.Rdev)), unix.Minor(uint64(st.Rdev)))]
			}
			out = append(out, d)
		}
		return out
	}
	volUblkStop = func(id int) error {
		done := make(chan error, 1)
		go func() { done <- ublk.StopDev(id) }()
		select {
		case err := <-done:
			return err
		case <-time.After(20 * time.Second):
			return fmt.Errorf("ublk STOP_DEV %d did not return within 20s", id)
		}
	}
	volIsZombie = volZombie
)

// volFreeZombieDaemon stops the devices a zombie daemon holding the daemon
// lock still serves. It reports whether it found one.
func volFreeZombieDaemon() bool {
	pid := volLockHolder()
	if pid <= 0 || !volIsZombie(pid) {
		return false
	}
	ids := zombieDevices(volUblkDevices(), pid)
	log.Printf("[host-agent] volumes: daemon pid=%d is a zombie holding the daemon lock (threads stuck on I/O to its own devices); stopping its host-mounted ublk devices %v", pid, ids)
	for _, id := range ids {
		if err := volUblkStop(id); err != nil {
			log.Printf("[host-agent] volumes: stop ublk device %d of zombie daemon %d: %v", id, pid, err)
		}
	}
	return true
}
