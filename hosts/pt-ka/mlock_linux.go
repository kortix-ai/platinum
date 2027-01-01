package main

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"syscall"
)

const mclOnfault = 4 // MCL_ONFAULT, Linux 4.4; package syscall has no name for it

// lockMemory keeps the keepalive's pages in RAM: under memory pressure on a
// guest whose disk is stalled, a page read back from that disk would stop the
// pings that keep its network alive. Best-effort.
//
// Its own file is read in and locked; every other page mapped now is locked
// once it is used, or 32 MB the Go runtime leaves empty would be filled and
// held. As invm-agent's lockMemory (hosts/invm-agent/cmd/invm-agent/control.go),
// and as there, everything is locked the plain way when that is refused.
func lockMemory() {
	if syscall.Mlockall(syscall.MCL_CURRENT|mclOnfault) == nil && lockOwnFile() == nil {
		return
	}
	_ = syscall.Mlockall(syscall.MCL_CURRENT)
}

func lockOwnFile() error {
	maps, err := os.ReadFile("/proc/self/maps")
	if err != nil {
		return err
	}
	locked := 0
	for _, l := range strings.Split(string(maps), "\n") {
		// start-end perms offset dev inode path; the inode is 0 for anonymous memory.
		f := strings.Fields(l)
		if len(f) < 5 || f[4] == "0" || f[1][0] != 'r' {
			continue
		}
		from, to, _ := strings.Cut(f[0], "-")
		start, e1 := strconv.ParseUint(from, 16, 64)
		end, e2 := strconv.ParseUint(to, 16, 64)
		if e1 != nil || e2 != nil || end <= start {
			return errors.New("maps line " + l)
		}
		if _, _, e := syscall.Syscall(syscall.SYS_MLOCK, uintptr(start), uintptr(end-start), 0); e != 0 {
			return e
		}
		locked++
	}
	if locked == 0 {
		return errors.New("no mapping of a file")
	}
	return nil
}
