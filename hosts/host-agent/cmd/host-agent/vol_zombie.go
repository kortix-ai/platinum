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
// daemon starts, every ublk device the zombie still serves (GET_DEV_INFO's
// server pid) is stopped: on a device with no live server the kernel fails
// its held requests with EIO, the stuck threads return, the zombie goes and
// releases the lock, and the new daemon recovers the rest as after a crash.
// Only devices whose server is that exact zombie are touched.

import (
	"bytes"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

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

// ublkDev is a device as GET_DEV_INFO answers it.
type ublkDev struct{ id, srvPid int }

// zombieDevices: the devices whose server is pid.
func zombieDevices(devs []ublkDev, pid int) []int {
	var out []int
	for _, d := range devs {
		if pid > 0 && d.srvPid == pid {
			out = append(out, d.id)
		}
	}
	return out
}

var (
	volUblkDevices = func() []ublkDev {
		paths, _ := filepath.Glob("/dev/ublkc*")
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
			out = append(out, ublkDev{id: id, srvPid: int(info.SrvPid)})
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
	log.Printf("[host-agent] volumes: daemon pid=%d is a zombie holding the daemon lock (threads stuck on I/O to its own devices); stopping its ublk devices %v", pid, ids)
	for _, id := range ids {
		if err := volUblkStop(id); err != nil {
			log.Printf("[host-agent] volumes: stop ublk device %d of zombie daemon %d: %v", id, pid, err)
		}
	}
	return true
}
